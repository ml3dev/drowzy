// The "sleep it anyway" button, in the real popup page and the real side panel
// page, pressed with real mouse and keyboard input. Messages to the worker are
// replaced with a recorder, so this checks what the page asks for, not what the
// worker does with it (the simulated tests cover that).
'use strict';

const lib = require('./lib');
const { sleep } = lib;

async function checkPage(r, file) {
  let label = file.replace('.html', '');
  let { targetId } = await r.cdp.send('Target.createTarget', { url: 'chrome-extension://' + r.drowzy + '/' + file });
  let p = await lib.attach(r.cdp, targetId);
  await sleep(1500);
  await r.cdp.send('Emulation.setDeviceMetricsOverride', { width: 420, height: 800, deviceScaleFactor: 1, mobile: false }, p.sessionId);
  // a suspend without ignoreUnsavedInput is refused for unsaved input, one with it succeeds
  await p.eval(`(() => {
    window.__calls = [];
    loadAll = async function() {};
    msg = async function(d) {
      if (/suspend/.test(d.action)) window.__calls.push({ action: d.action, anyway: d.ignoreUnsavedInput, tabId: d.tabId });
      if (d.action === 'suspendTab' || d.action === 'suspendCurrent') {
        return d.ignoreUnsavedInput ? { success: true } : { success: false, reasonKey: 'suspendFailedForm' };
      }
      return {};
    };
    _tabListSig = '';
    renderTabList([{ id: 77, title: 'Draft', url: 'https://example.com/', favIconUrl: '', status: 'idle', protectReason: null, timeLeft: 0, keptAwake: false, waitReason: 'form', pinned: false, audible: false }]);
    let cur = document.getElementById('btnSuspendCurrent');
    cur.style.display = ''; cur.disabled = false;
    return true;
  })()`);

  const reset = () => p.eval(`(window.__calls = [], disarmUnsaved(), true)`);
  const calls = () => p.eval(`window.__calls`);
  const armed = sel => p.eval(`document.querySelector('${sel}').classList.contains('confirming')`);
  const center = async sel => {
    await p.eval(`document.querySelector('${sel}').scrollIntoView({ block: 'center' }), true`);
    return p.eval(`(() => { let b = document.querySelector('${sel}').getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; })()`);
  };
  const mouse = (type, at, clickCount) => r.cdp.send('Input.dispatchMouseEvent', { type, x: at.x, y: at.y, button: 'left', clickCount }, p.sessionId);
  const click = async (sel, clickCount = 1) => { let at = await center(sel); await mouse('mouseMoved', at, 0); await mouse('mousePressed', at, clickCount); await mouse('mouseReleased', at, clickCount); };
  const doubleClick = async sel => { await click(sel, 1); await sleep(80); await click(sel, 2); };
  // Enter the way a keyboard sends it: a key down, the character, a key up
  const key = async (type, autoRepeat) => {
    let base = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, autoRepeat: !!autoRepeat };
    if (type === 'keyUp') return r.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base }, p.sessionId);
    await r.cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base }, p.sessionId);
    await r.cdp.send('Input.dispatchKeyEvent', { type: 'char', text: '\r', unmodifiedText: '\r', ...base }, p.sessionId);
  };
  const forced = list => list.filter(c => c.anyway === true).length;
  const ROW = '.tab-suspend-btn', CUR = '#btnSuspendCurrent';

  // one press: asks normally, then warns and arms
  await reset();
  await click(ROW); await sleep(300);
  let c = await calls();
  let toast = await p.eval(`({ text: document.getElementById('toast').textContent, shown: document.getElementById('toast').classList.contains('show'), want: chrome.i18n.getMessage('confirmSleepUnsaved') })`);
  r.check(label + ': one press asks normally and shows the warning', c.length === 1 && c[0].anyway === false && (await armed(ROW)) && toast.shown && toast.text === toast.want, toast.text);

  // a deliberate second press after a moment: sleeps it anyway
  await sleep(700);
  await click(ROW); await sleep(300);
  c = await calls();
  r.check(label + ': a separate second press sleeps it anyway', c.length === 2 && c[1].anyway === true, JSON.stringify(c));

  // a double-click is one gesture: never a confirmation
  await reset();
  await doubleClick(ROW); await sleep(1200);
  c = await calls();
  r.check(label + ': a double-click does not sleep it', forced(c) === 0 && (await armed(ROW)), JSON.stringify(c));

  // two quick separate clicks: the second one is too soon and is ignored
  await reset();
  await click(ROW); await sleep(250);
  await click(ROW); await sleep(300);
  c = await calls();
  r.check(label + ': a second click within 0.6 s is ignored', forced(c) === 0 && c.length === 1, JSON.stringify(c));

  // Enter held down on the button: key repeats are not new presses
  await reset();
  await r.cdp.send('Page.bringToFront', {}, p.sessionId).catch(() => {});
  await r.cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }, p.sessionId).catch(() => {});
  await p.eval(`(document.querySelector('${ROW}').focus(), true)`);
  await key('keyDown'); await sleep(300);
  for (let i = 0; i < 25; i++) { await key('keyDown', true); await sleep(40); }
  await key('keyUp'); await sleep(300);
  c = await calls();
  r.check(label + ': holding Enter down does not sleep it', c.length >= 1 && forced(c) === 0, c.length + ' requests, ' + forced(c) + ' forced');
  await sleep(300);
  await key('keyDown'); await key('keyUp'); await sleep(300);
  c = await calls();
  r.check(label + ': a new Enter press afterwards does', forced(c) === 1, JSON.stringify(c.slice(-1)));

  // the warning expires
  await reset();
  await click(ROW); await sleep(4400);
  let stillArmed = await armed(ROW);
  await click(ROW); await sleep(300);
  c = await calls();
  r.check(label + ': after four seconds the button is back to normal', !stillArmed && c.length === 2 && forced(c) === 0, JSON.stringify(c));

  // Suspend this tab: armed for one tab, never carried over to another
  await reset();
  await p.eval(`(_currentTabId = 5, true)`);
  await click(CUR); await sleep(300);
  let curArmed = await armed(CUR);
  await p.eval(`(_currentTabId = 6, true)`);
  await sleep(700);
  await click(CUR); await sleep(300);
  c = await calls();
  r.check(label + ': Suspend this tab warns, and a switch to another tab cancels it', curArmed && c.length === 2 && forced(c) === 0 && c[1].tabId === 6, JSON.stringify(c));
  await sleep(700);
  await click(CUR); await sleep(300);
  c = await calls();
  r.check(label + ': Suspend this tab, second press on the same tab sleeps it', c.length === 3 && c[2].anyway === true && c[2].tabId === 6, JSON.stringify(c[2]));

  await p.detach();
  await r.cdp.send('Target.closeTarget', { targetId }).catch(() => {});
}

module.exports = {
  popup: {
    about: 'the two-press "sleep it anyway" in the popup and the side panel, with real clicks and keys',
    minutes: () => 1,
    async run(r) {
      await r.start();
      await checkPage(r, 'popup.html');
      await checkPage(r, 'sidepanel.html');
    }
  }
};
