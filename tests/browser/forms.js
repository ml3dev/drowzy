// Protect tabs with forms in a real page: what counts as unsaved input, what
// lets a tab go, and that the page script keeps nothing but references.
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { sleep } = require('./lib');

const PAGES = {
  'ce': '<div id="f" contenteditable="true"></div>',
  'ce-sent': '<div id="f" contenteditable="true"></div>',
  'ta': '<form onsubmit="event.preventDefault()"><textarea id="f"></textarea><button id="go">Send</button></form>',
  'ta-submitted': '<form onsubmit="event.preventDefault()"><textarea id="f"></textarea><button id="go">Send</button></form>',
  'search': '<input id="f" type="search"><div role="search"><input id="g" type="text"></div>',
  'checkbox-outside': '<label><input id="f" type="checkbox"> dark mode</label>',
  'select-form': '<form><select id="f"><option>one</option><option>two</option></select></form>',
  'prefill': '<input id="f" type="text"><script>document.getElementById("f").value = "filled in by the page";</script>',
  'untrusted': '<textarea id="f"></textarea><script>setTimeout(() => { let f = document.getElementById("f"); f.value = "script"; f.dispatchEvent(new Event("input", { bubbles: true })); }, 300);</script>',
  'password': '<form><input id="f" type="password"></form>',
  'shadow': '<div id="host"></div><script>document.getElementById("host").attachShadow({ mode: "open" }).innerHTML = "<input id=f>";</script>',
  'file': '<form><input id="f" type="file"></form>',
  'kept': '<textarea id="f"></textarea>',
  'override': '<textarea id="f"></textarea>',
  'old-ta': '<textarea id="f"></textarea>',
  'old-ce': '<div id="f" contenteditable="true"></div>',
  'old-reloaded': '<div id="f" contenteditable="true"></div>',
  'neutral': '<p>nothing to fill in</p>',
  'hist-ta': '<textarea id="f"></textarea>',
  'hist-fill': '<input id="f" type="text"><script>document.getElementById("f").value = "filled in by the page";</script>',
  'hist-ro': '<input id="f" type="text" readonly><script>document.getElementById("f").value = "filled in by the page";</script>',
  'hist-away': '<p>another page</p>',
  'woken': '<textarea id="f"></textarea>',
  'woken-away': '<p>another tab</p>',
  'big': '<form>' + Array.from({ length: 5000 }, (_, i) => '<input name="n' + i + '">').join('') + '</form>'
};

// What each page should be three minutes after the user left it, on a one
// minute timer, and why.
const EXPECT = {
  'ce': [true, 'text typed into an editor'],
  'ta': [true, 'text typed into a textarea'],
  'select-form': [true, 'a menu changed inside a form'],
  'password': [true, 'a password typed and not submitted'],
  'shadow': [true, 'a field inside an open shadow root'],
  'file': [true, 'a file picked and not sent'],
  'kept': [true, 'unsaved text, with the page clock a day and an hour later'],
  'old-ta': [true, 'a page open before the setting, textarea typed: field comparison'],
  'old-reloaded': [true, 'a page open before the setting, reloaded, then typed into'],
  'ce-sent': [false, 'an editor emptied after sending'],
  'ta-submitted': [false, 'a form submitted'],
  'search': [false, 'search boxes'],
  'checkbox-outside': [false, 'a checkbox that is not in a form'],
  'prefill': [false, 'a value the page filled in itself'],
  'untrusted': [false, 'an input event fired by page script'],
  'old-ce': [false, 'known limit: editor typed in a page open before the setting'],
  'hist-ta': [true, 'a draft Chrome refilled when going back (a page brought back from history)'],
  'woken': [true, 'a draft in a tab put to sleep by hand and woken again'],
  'hist-fill': [true, 'known cost: a visible text field the page fills itself, after going back,'],
  'hist-ro': [false, 'a read-only field the page fills itself, after going back,'],
  'big': [false, 'a page with 5000 untouched fields']
};

async function run(r) {
  let file = path.join(os.tmpdir(), 'drowzy-test-upload.txt');
  fs.writeFileSync(file, 'test file');
  // without the back/forward cache, going back reloads the page the way a restored session does
  await r.start({ grantPageAccess: true, pages: PAGES, args: ['--disable-features=BackForwardCache'] });
  let open = async name => { await r.open(name, true); await r.waitLoaded(name); await sleep(300); };

  // pages that were already open when the setting is turned on
  for (let n of ['old-ta', 'old-ce', 'old-reloaded']) await open(n);
  let s0 = await r.settings({ suspendAfterMinutes: 1, protectForms: true });
  let registered = await r.worker(`chrome.scripting.getRegisteredContentScripts()`);
  r.check('turning the setting on registers the page script', s0.protectForms && registered.some(x => x.id === 'drowzy-formwatch' && x.runAt === 'document_start'), JSON.stringify(registered.map(x => x.id)));
  for (let n of ['old-ta', 'old-ce']) {
    await r.go(n); await sleep(300);
    let p = await r.page(n);
    await p.type(`document.getElementById('f')`, 'typed before the setting was on');
    await p.detach();
  }
  await r.go('old-reloaded');
  await r.obs.eval(`chrome.tabs.reload(${(await r.tab('old-reloaded')).id}).then(() => 1)`);
  await sleep(500); await r.waitLoaded('old-reloaded'); await sleep(300);
  { let p = await r.page('old-reloaded'); await p.type(`document.getElementById('f')`, 'typed after a reload'); await p.detach(); }

  let answers = {};
  for (let n of Object.keys(PAGES).filter(n => !/^old-|^neutral$|^hist-|^woken/.test(n))) {
    await open(n);
    let p = await r.page(n);
    let watch = await p.isolated(`({ seenFromStart: _seenFromStart })`);
    if (!watch || watch.seenFromStart !== true) r.check(n + ': page script watched from the start', false, JSON.stringify(watch));
    if (n === 'ce' || n === 'ce-sent') await p.type(`document.getElementById('f')`, 'half a reply');
    if (n === 'ce-sent') await p.eval(`document.getElementById('f').textContent = ''`);
    if (['ta', 'ta-submitted', 'kept', 'override'].includes(n)) await p.type(`document.getElementById('f')`, 'a long answer');
    if (n === 'ta-submitted') { await p.click(`document.getElementById('go')`); await sleep(200); }
    if (n === 'search') { await p.type(`document.getElementById('f')`, 'cheap flights'); await p.type(`document.getElementById('g')`, 'more search'); }
    if (n === 'checkbox-outside') await p.click(`document.getElementById('f')`);
    if (n === 'select-form') {
      await p.eval(`document.getElementById('f').focus()`);
      for (let type of ['keyDown', 'keyUp']) await r.cdp.send('Input.dispatchKeyEvent', { type, key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 }, p.sessionId);
    }
    if (n === 'password') await p.type(`document.getElementById('f')`, 'hunter2');
    if (n === 'shadow') await p.type(`document.getElementById('host').shadowRoot.getElementById('f')`, 'inside a shadow root');
    if (n === 'file') {
      await r.cdp.send('DOM.enable', {}, p.sessionId);
      let doc = await r.cdp.send('DOM.getDocument', {}, p.sessionId);
      let q = await r.cdp.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '#f' }, p.sessionId);
      await r.cdp.send('DOM.setFileInputFiles', { files: [file], nodeId: q.nodeId }, p.sessionId);
    }
    if (n === 'big') {
      let perf = await p.isolated(`(() => {
        let el = document.querySelector('input');
        let ev = { isTrusted: true, composedPath: () => [el], target: el };
        let t0 = performance.now(); for (let i = 0; i < 100000; i++) noteEdit(ev); let perEditUs = (performance.now() - t0) / 100;
        t0 = performance.now(); for (let i = 0; i < 1000; i++) hasUnsavedFormData(); let checkUs = performance.now() - t0;
        let saved = _seenFromStart; _seenFromStart = false;
        t0 = performance.now(); for (let i = 0; i < 100; i++) scanFields(); let scanMs = (performance.now() - t0) / 100;
        _seenFromStart = saved; _edited = [];
        return { perEditUs, checkUs, scan5000FieldsMs: scanMs };
      })()`);
      r.say('cost: ' + JSON.stringify(perf));
    }
    answers[n] = await p.isolated(`hasUnsavedFormData()`);
    await p.detach();
  }

  // pages brought back from history: Chrome refills text fields, with no input event
  for (let n of ['hist-ta', 'hist-fill', 'hist-ro']) {
    await open(n);
    if (n === 'hist-ta') { let p = await r.page(n); await p.type(`document.getElementById('f')`, 'a draft before going away'); await p.detach(); }
    let p = await r.page(n);
    await p.eval(`(location.href = '${r.base}hist-away', true)`).catch(() => {});
    await p.detach();
    await sleep(1500);
    let away = await r.page('hist-away');
    await away.eval(`(history.back(), true)`).catch(() => {});
    await away.detach();
    await sleep(1500); await r.waitLoaded(n); await sleep(300);
    let q = await r.page(n);
    let info = await q.isolated(`({ historyLoad: _historyLoad, answer: hasUnsavedFormData() })`);
    let value = await q.eval(`document.getElementById('f').value`);
    await q.detach();
    answers[n] = info.answer;
    if (n === 'hist-ta') r.check('going back reloads the page as a history load, and Chrome refills the draft', info.historyLoad === true && value === 'a draft before going away', JSON.stringify({ value, historyLoad: info.historyLoad }));
  }

  // a draft put to sleep on purpose (the second press), then woken: Chrome refills it
  await open('woken');
  { let p = await r.page('woken'); await p.type(`document.getElementById('f')`, 'a draft put to sleep by hand'); await p.detach(); }
  await open('woken-away');
  // Chrome keeps a page's form text for a sleeping tab only once it has saved
  // the page's state, which takes a moment: a tab put to sleep within a second
  // or two of typing comes back empty (measured), whoever puts it to sleep
  await sleep(8000);
  let slept = await r.worker(`handleMessage({ action: 'suspendTab', tabId: ${(await r.tab('woken')).id}, ignoreUnsavedInput: true })`);
  await sleep(500);
  r.check('setup: the woken draft tab was put to sleep by hand', slept.success && (await r.asleep('woken')), JSON.stringify(slept));
  await r.go('woken'); await sleep(2500); await r.waitLoaded('woken');
  { let q = await r.page('woken'); let info = await q.isolated(`({ historyLoad: _historyLoad, answer: hasUnsavedFormData() })`); let value = await q.eval(`document.getElementById('f').value`); await q.detach();
    answers.woken = info.answer;
    r.check('waking a tab is a history load, and Chrome refills the draft', info.historyLoad === true && value === 'a draft put to sleep by hand', JSON.stringify({ value, historyLoad: info.historyLoad })); }
  await r.go('woken-away');

  // what the page script holds per edited field: a reference to it, no text
  { let p = await r.page('ta'); let kept = await p.isolated(`JSON.stringify(_edited.map(x => x instanceof Element ? 'element' : typeof x))`); await p.detach();
    r.check('the page script keeps only references to the edited fields', kept === '["element"]', kept); }

  await open('neutral');
  let leftAt = Date.now();
  // a day and an hour later, as far as the 'kept' page can tell. Moved after
  // leaving: leaving blurs the field, and its change event counts as an edit.
  { let p = await r.page('kept'); answers.kept = await p.isolated(`(() => { let real = Date.now; Date.now = () => real() + 25 * 3600e3; return hasUnsavedFormData(); })()`); await p.detach(); }

  // sleeping a tab with unsaved input by hand: refused, then done when asked again
  let id = (await r.tab('override')).id;
  let first = await r.worker(`handleMessage({ action: 'suspendTab', tabId: ${id} })`);
  r.check('a tab with unsaved input is not slept by a single manual request', !first.success && first.reasonKey === 'suspendFailedForm' && !(await r.asleep('override')), JSON.stringify(first));
  let second = await r.worker(`handleMessage({ action: 'suspendTab', tabId: ${id}, ignoreUnsavedInput: true })`);
  r.check('"sleep it anyway" puts it to sleep', second.success && (await r.asleep('override')), JSON.stringify(second));

  r.say('left everything; waiting 3 minutes on a 1 minute timer');
  await sleep(180000 - (Date.now() - leftAt));
  for (let [n, [awake, why]] of Object.entries(EXPECT)) {
    let t = await r.tab(n);
    let isAwake = !!(t && !t.discarded);
    let ans = n in answers ? ' (page answered ' + answers[n] + ')' : '';
    r.check(n + ': ' + why + (awake ? ' keeps the tab awake' : ' does not hold the tab'), isAwake === awake, (isAwake ? 'awake' : 'asleep') + ans);
  }
  try { fs.unlinkSync(file); } catch {}
}

module.exports = {
  forms: {
    about: 'Protect tabs with forms: what holds a tab, what lets it go, what is kept',
    minutes: () => 5,
    run
  }
};
