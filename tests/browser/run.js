#!/usr/bin/env node
// Real-browser tests for Drowzy. See tests/browser/README.md.
//
//   node tests/browser/run.js --list
//   node tests/browser/run.js issue5 wake split
//   node tests/browser/run.js all --browser "C:/path/to/opera.exe"
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const lib = require('./lib');
const SCENARIOS = Object.assign({}, require('./scenarios'), require('./forms'), require('./popup'));

const MIN = 60000;

function parseArgs(argv) {
  let opts = { names: [], ext: lib.REPO, browser: lib.defaultBrowser(), timer: null, keep: false, out: null, list: false };
  for (let i = 0; i < argv.length; i++) {
    let a = argv[i];
    if (a === '--ext') opts.ext = path.resolve(argv[++i]);
    else if (a === '--browser') opts.browser = argv[++i];
    else if (a === '--timer') opts.timer = Number(argv[++i]);
    else if (a === '--out') opts.out = path.resolve(argv[++i]);
    else if (a === '--keep') opts.keep = true;
    else if (a === '--list' || a === '--help' || a === '-h') opts.list = true;
    else opts.names.push(a);
  }
  if (opts.names.includes('all')) opts.names = Object.keys(SCENARIOS);
  return opts;
}

// One browser, one copy of Drowzy, the observer, and a local page server.
class Run {
  constructor(name, opts) {
    this.name = name;
    this.opts = opts;
    this.checks = [];
    this.t0 = Date.now();
    this.cleanup = [];
  }

  say(...a) {
    console.log('  [' + ((Date.now() - this.t0) / 1000).toFixed(1).padStart(6) + 's]', ...a);
  }

  check(name, ok, detail) {
    this.checks.push({ name, ok: !!ok, detail: detail || '' });
    this.say((ok ? 'PASS ' : 'FAIL ') + name + (detail ? ' - ' + detail : ''));
  }

  // a check this browser cannot run: reported, but neither passed nor failed
  skip(name, why) {
    this.checks.push({ name, ok: true, skipped: true, detail: why || '' });
    this.say('SKIP ' + name + (why ? ' - ' + why : ''));
  }

  async start({ prefs, grantPageAccess = false, pages, args = [] } = {}) {
    let ext = lib.copyExtension(this.opts.ext, { grantPageAccess });
    if (!this.opts.keep) this.cleanup.push(() => lib.removeTempDir(ext));
    let { srv, base } = await lib.startServer(pages);
    this.cleanup.push(() => srv.close());
    this.base = base;
    this.browser = await lib.launch({ browser: this.opts.browser, prefs, args, keep: this.opts.keep });
    this.cdp = this.browser.cdp;
    this.drowzy = await lib.loadExtension(this.cdp, ext);
    let obsId = await lib.loadExtension(this.cdp, path.join(__dirname, 'observer'));
    this.obs = await lib.attach(this.cdp, (await lib.findWorker(this.cdp, obsId)).targetId);
    this.contexts = [];
    this.cdp.on(m => { if (m.method === 'Runtime.executionContextCreated') this.contexts.push(m); });
    await lib.sleep(1500);
    // the onboarding page install opens
    await this.obs.eval(`(async () => { for (let t of await chrome.tabs.query({})) if (t.url.startsWith('chrome-extension://')) await chrome.tabs.remove(t.id); })()`);
    this.version = await this.worker(`chrome.runtime.getManifest().version`);
    this.say('Drowzy ' + this.version + ' in ' + path.basename(this.opts.browser));
  }

  async stop() {
    if (this.browser) await this.browser.close();
    for (let fn of this.cleanup.reverse()) { try { fn(); } catch {} }
  }

  // tabs are found by page name: a discard gives a tab a new id in Chrome 158
  async tab(name) { return (await this.obs.eval(`self.snap()`)).find(t => t.url === this.base + name); }
  async open(name, active) { return this.obs.eval(`chrome.tabs.create({ url: '${this.base}${name}', active: ${!!active} }).then(t => t.id)`); }
  async go(name) {
    let t = await this.tab(name);
    await this.obs.eval(`chrome.tabs.update(${t.id}, { active: true }).then(() => 1)`);
    return Date.now();
  }
  async asleep(name) { let t = await this.tab(name); return !!(t && t.discarded); }
  async waitAsleep(name, ms) {
    let start = Date.now();
    while (Date.now() - start < ms) {
      if (await this.asleep(name)) return Date.now();
      await lib.sleep(1000);
    }
    return null;
  }
  async waitLoaded(name) {
    for (let i = 0; i < 60; i++) {
      let t = await this.tab(name);
      if (t && t.status === 'complete') return;
      await lib.sleep(200);
    }
  }
  worker(expr) { return lib.withWorker(this.cdp, this.drowzy, w => w.eval(expr)); }
  settings(patch) {
    return this.worker(`(async () => { let s = await handleMessage({ action: 'getSettings' }); Object.assign(s, ${JSON.stringify(patch)}); await handleMessage({ action: 'updateSettings', settings: s }); return handleMessage({ action: 'getSettings' }); })()`);
  }
  stats() { return this.worker(`chrome.storage.local.get('drowzy_stats').then(d => (d.drowzy_stats || {}).totalTabsSuspended || 0)`); }
  workerRunning() { return lib.workerRunning(this.cdp, this.drowzy); }

  // a debugging session on one of the test pages, and Drowzy's isolated world in it
  async page(name) {
    let { targetInfos } = await this.cdp.send('Target.getTargets');
    let t = targetInfos.find(x => x.type === 'page' && x.url === this.base + name);
    let s = await lib.attach(this.cdp, t.targetId);
    let run = this;
    s.isolated = async function(expr) {
      let ctx = run.contexts.filter(m => m.sessionId === s.sessionId && m.params.context.origin === 'chrome-extension://' + run.drowzy).pop();
      if (!ctx) return { error: 'no isolated world' };
      return s.eval(expr, ctx.params.context.id);
    };
    s.type = async function(selectorExpr, text) {
      await s.eval(`(${selectorExpr}).focus()`);
      await run.cdp.send('Input.insertText', { text }, s.sessionId);
    };
    s.click = async function(selectorExpr) {
      let box = await s.eval(`(() => { let r = (${selectorExpr}).getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
      for (let type of ['mousePressed', 'mouseReleased']) {
        await run.cdp.send('Input.dispatchMouseEvent', { type, x: box.x, y: box.y, button: 'left', clickCount: 1 }, s.sessionId);
      }
    };
    return s;
  }
}

// Seconds after leaving that a tab should sleep on a `minutes` timer: the timer
// itself, plus up to one check interval and the 2.5 second warning.
function sleptOnTime(at, leftAt, minutes) {
  if (!at) return false;
  let s = (at - leftAt) / 1000;
  return s >= minutes * 60 && s <= minutes * 60 + 70;
}

async function main() {
  let opts = parseArgs(process.argv.slice(2));
  if (opts.list || !opts.names.length) {
    console.log('usage: node tests/browser/run.js <scenario...|all> [--ext DIR] [--browser PATH] [--timer MIN] [--keep] [--out FILE]\n');
    for (let [name, s] of Object.entries(SCENARIOS)) console.log('  ' + name.padEnd(13) + '~' + String(s.minutes(opts)).padStart(2) + ' min  ' + s.about);
    return;
  }
  let unknown = opts.names.filter(n => !SCENARIOS[n]);
  if (unknown.length) throw new Error('unknown scenario: ' + unknown.join(', ') + ' (see --list)');
  if (!fs.existsSync(path.join(opts.ext, 'manifest.json'))) throw new Error('no manifest.json in ' + opts.ext);

  let results = [];
  for (let name of opts.names) {
    console.log('\n' + name + ': ' + SCENARIOS[name].about);
    let run = new Run(name, opts);
    try {
      await SCENARIOS[name].run(run, { ...opts, MIN, sleptOnTime });
    } catch (e) {
      run.check('ran to the end', false, String(e && e.stack || e).split('\n')[0]);
    } finally {
      await run.stop();
    }
    results.push({ name, version: run.version, checks: run.checks });
  }

  let all = results.flatMap(r => r.checks);
  let failed = all.filter(c => !c.ok);
  let skipped = all.filter(c => c.skipped);
  let ran = all.length - skipped.length;
  console.log('\n' + (ran - failed.length) + ' of ' + ran + ' checks passed' + (skipped.length ? ', ' + skipped.length + ' skipped' : '') + (failed.length ? ', failed:' : ''));
  for (let r of results) for (let c of r.checks) if (!c.ok) console.log('  ' + r.name + ': ' + c.name + (c.detail ? ' - ' + c.detail : ''));
  if (opts.out) fs.writeFileSync(opts.out, JSON.stringify({ browser: opts.browser, ext: opts.ext, results }, null, 2));
  process.exitCode = failed.length ? 1 : 0;
}

main().catch(e => { console.error(e.message || e); process.exitCode = 2; });
