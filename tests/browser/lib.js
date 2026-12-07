// Real-browser test harness. Drives a real Chrome (or another Chromium browser,
// such as Opera GX) over the DevTools protocol on a pipe. No dependencies.
//
// Every run gets a brand-new profile in the system temp folder and a temporary
// copy of the extension. Your normal browser profile is never opened, and the
// repository is never written to. Both temporary folders are deleted when the
// browser closes, unless --keep is given.
'use strict';

const { spawn } = require('node:child_process');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO = path.join(__dirname, '..', '..');
const TEMP_PREFIX = 'drowzy-test-';

// The files that ship, as in scripts/package.sh. Only these are copied.
const SHIPPED = [
  'manifest.json', 'background.js', 'formcheck.js', 'icons.js',
  'popup.html', 'popup.css', 'popup.js', 'sidepanel.html',
  'onboarding.html', 'onboarding.js', 'changelog.html', 'changelog.js',
  'privacy-policy.html', 'privacy-policy.js', 'LICENSE', '_locales', 'icons'
];

const sleep = ms => new Promise(r => setTimeout(r, ms));

function defaultBrowser() {
  if (process.env.BROWSER) return process.env.BROWSER;
  if (process.platform === 'win32') return 'C:/Program Files/Google/Chrome/Application/chrome.exe';
  if (process.platform === 'darwin') return '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  return 'google-chrome';
}

// A folder this harness made: inside the temp folder and carrying its prefix.
// Nothing else is ever deleted.
function ownTempDir(dir) {
  let tmp = path.resolve(os.tmpdir());
  let abs = path.resolve(dir);
  return path.dirname(abs) === tmp && path.basename(abs).startsWith(TEMP_PREFIX);
}

function removeTempDir(dir) {
  if (dir && ownTempDir(dir)) {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); } catch {}
  }
}

function makeTempDir(kind) {
  return fs.mkdtempSync(path.join(os.tmpdir(), TEMP_PREFIX + kind + '-'));
}

// A temporary copy of an extension folder. With grantPageAccess, the copy's
// manifest asks for <all_urls> up front, standing in for the optional
// permission a user grants by clicking, which a test cannot do.
function copyExtension(src, { grantPageAccess = false } = {}) {
  let dir = makeTempDir('ext');
  for (let name of SHIPPED) {
    let from = path.join(src, name);
    if (fs.existsSync(from)) fs.cpSync(from, path.join(dir, name), { recursive: true });
  }
  if (grantPageAccess) {
    let file = path.join(dir, 'manifest.json');
    let m = JSON.parse(fs.readFileSync(file, 'utf8'));
    m.host_permissions = ['<all_urls>'];
    fs.writeFileSync(file, JSON.stringify(m, null, 2));
  }
  return dir;
}

// Plain test pages on 127.0.0.1. `pages` maps a path to the body of a page.
function startServer(pages = {}) {
  return new Promise(resolve => {
    let srv = http.createServer((req, res) => {
      let name = decodeURIComponent(req.url.split('?')[0].replace(/^\/+/, '')) || 'root';
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      let body = pages[name] || '<input id="f">';
      res.end('<!doctype html><title>' + name + '</title><body><h1>' + name + '</h1>' + body + '</body>');
    });
    srv.listen(0, '127.0.0.1', () => resolve({ srv, base: 'http://127.0.0.1:' + srv.address().port + '/' }));
  });
}

// The DevTools protocol over --remote-debugging-pipe: JSON messages separated
// by NUL bytes, the browser reading from fd 3 and writing to fd 4.
class CDP {
  constructor(proc) {
    this.w = proc.stdio[3];
    this.id = 0;
    this.pending = new Map();
    this.handlers = [];
    let buf = '';
    proc.stdio[4].on('data', chunk => {
      buf += chunk.toString('utf8');
      let i;
      while ((i = buf.indexOf('\0')) >= 0) {
        let msg = JSON.parse(buf.slice(0, i));
        buf = buf.slice(i + 1);
        if (msg.id && this.pending.has(msg.id)) {
          let { res, rej, method } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error) rej(new Error(method + ': ' + JSON.stringify(msg.error))); else res(msg.result);
        } else if (msg.method) {
          for (let h of this.handlers) h(msg);
        }
      }
    });
  }
  send(method, params = {}, sessionId) {
    let id = ++this.id;
    let m = { id, method, params };
    if (sessionId) m.sessionId = sessionId;
    return new Promise((res, rej) => {
      this.pending.set(id, { res, rej, method });
      this.w.write(JSON.stringify(m) + '\0');
    });
  }
  on(fn) { this.handlers.push(fn); }
}

// starts from the process id, so two runs side by side rarely share a spot
let windowSlot = Number(process.env.DROWZY_TEST_WINDOW_SLOT) || process.pid;

// Starts the browser on a new throwaway profile. `prefs` is written into that
// profile's Preferences before the first start (used for Memory Saver).
async function launch({ browser = defaultBrowser(), prefs, args = [], keep = false } = {}) {
  let profile = makeTempDir('profile');
  if (prefs) {
    fs.mkdirSync(path.join(profile, 'Default'), { recursive: true });
    fs.writeFileSync(path.join(profile, 'Default', 'Preferences'), JSON.stringify(prefs));
  }
  // Windows that sit exactly on top of each other hide one another, and Chrome
  // refreshes tab.lastAccessed when a hidden window is shown again. Each run
  // gets its own spot.
  let slot = windowSlot++ % 6;
  let proc = spawn(browser, [
    '--user-data-dir=' + profile,
    '--remote-debugging-pipe',
    '--enable-unsafe-extension-debugging',
    '--no-first-run', '--no-default-browser-check',
    '--disable-search-engine-choice-screen',
    '--window-size=900,650', '--window-position=' + (40 + slot * 60) + ',' + (40 + slot * 40),
    ...args,
    'about:blank'
  ], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  let exited = new Promise(r => proc.once('exit', r));
  let cdp = new CDP(proc);
  await cdp.send('Target.setDiscoverTargets', { discover: true });
  return {
    proc, cdp, profile,
    async close() {
      try { await Promise.race([cdp.send('Browser.close'), sleep(3000)]); } catch {}
      await Promise.race([exited, sleep(5000)]);
      try { proc.kill(); } catch {}
      await Promise.race([exited, sleep(3000)]);
      if (!keep) removeTempDir(profile);
    }
  };
}

async function loadExtension(cdp, dir) {
  return (await cdp.send('Extensions.loadUnpacked', { path: dir })).id;
}

async function findWorker(cdp, extId, timeoutMs = 10000) {
  let until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    let { targetInfos } = await cdp.send('Target.getTargets');
    let t = targetInfos.find(x => x.type === 'service_worker' && x.url.startsWith('chrome-extension://' + extId + '/'));
    if (t) return t;
    await sleep(250);
  }
  return null;
}

async function workerRunning(cdp, extId) {
  let { targetInfos } = await cdp.send('Target.getTargets');
  return targetInfos.some(x => x.type === 'service_worker' && x.url.startsWith('chrome-extension://' + extId + '/'));
}

// A debugging session on a target. While attached, a service worker is kept
// alive, so attach to Drowzy's worker only briefly (withWorker).
async function attach(cdp, targetId) {
  let { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  await cdp.send('Runtime.enable', {}, sessionId).catch(() => {});
  return {
    sessionId,
    async eval(expr, contextId) {
      let params = { expression: expr, awaitPromise: true, returnByValue: true };
      if (contextId) params.contextId = contextId;
      let r = await cdp.send('Runtime.evaluate', params, sessionId);
      if (r.exceptionDetails) throw new Error('eval: ' + JSON.stringify(r.exceptionDetails).slice(0, 400));
      return r.result.value;
    },
    async detach() { try { await cdp.send('Target.detachFromTarget', { sessionId }); } catch {} }
  };
}

// Runs fn with a short session on Drowzy's worker, waking it first if Chrome
// has stopped it: an extension page alone does not start a worker, a runtime
// message from one does.
async function withWorker(cdp, extId, fn) {
  let t = await findWorker(cdp, extId, 1500);
  let wake = null;
  if (!t) {
    wake = (await cdp.send('Target.createTarget', { url: 'chrome-extension://' + extId + '/privacy-policy.html', background: true })).targetId;
    let page = await attach(cdp, wake);
    await sleep(500);
    try { await page.eval(`chrome.runtime.sendMessage({ action: 'getStatus' }).catch(() => 0)`); } catch {}
    await page.detach();
    t = await findWorker(cdp, extId, 10000);
  }
  let s = await attach(cdp, t.targetId);
  try { return await fn(s); } finally {
    await s.detach();
    if (wake) await cdp.send('Target.closeTarget', { targetId: wake }).catch(() => {});
  }
}

module.exports = {
  REPO, SHIPPED, sleep, defaultBrowser, copyExtension, removeTempDir, startServer,
  launch, loadExtension, findWorker, workerRunning, attach, withWorker
};
