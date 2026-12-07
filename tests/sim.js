// A simulated Chromium browser that runs the real background.js under a fake
// clock, for the regression tests in this folder. No dependencies.
//
// Browser state (tabs, storage, alarms, registered content scripts) outlives
// the service worker. The worker can be stopped and started the way Manifest V3
// does it: a stop drops its memory and its pending timers and keeps
// chrome.storage.session; a browser restart also clears session storage.
//
// Modelled on what Chrome 158 does, as measured with the real browser:
//   - tab.lastAccessed is set when a tab is brought to the front and is not
//     touched when the user switches away from it
//   - a tab cannot be discarded while it is active
//   - an idle worker stops about 30 seconds after its last event
//   - split view: tab.splitViewId, -1 when not in a split
'use strict';

const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

const clone = v => v === undefined ? undefined : JSON.parse(JSON.stringify(v));
const realTick = () => new Promise(r => setImmediate(r));
const MIN = 60000;

class Browser {
  constructor(opts = {}) {
    // DROWZY_EXT_DIR runs the same tests against another copy, such as an
    // older release, to show a test fails where the bug is
    let extDir = opts.extDir || process.env.DROWZY_EXT_DIR || path.join(__dirname, '..');
    this.src = fs.readFileSync(path.join(extDir, 'background.js'), 'utf8');
    this.manifest = JSON.parse(fs.readFileSync(path.join(extDir, 'manifest.json'), 'utf8'));
    this.now = opts.start || Date.UTC(2026, 11, 6, 12, 0, 0);
    this.splitView = opts.splitView !== false;
    this.hostPermission = !!opts.hostPermission;
    this.tabs = new Map();
    this.nextId = 1000;
    this.focusedWindow = 1;
    this.store = { sync: {}, local: {}, session: {} };
    this.alarms = new Map();
    this.contentScripts = new Map();
    this.discards = [];
    this.sessionWrites = 0;
    this.worker = null;
    this.workerStarts = 0;
    this.lastEventAt = this.now;
    this.queue = [];
  }

  // ---- worker lifecycle ----

  startWorker() {
    let b = this;
    let w = { listeners: {}, timers: [], seq: 0 };
    const ev = name => ({ addListener: fn => { (w.listeners[name] = w.listeners[name] || []).push(fn); } });
    const area = name => ({
      get: async keys => {
        await realTick();
        let s = b.store[name], out = {};
        let list = keys == null ? Object.keys(s) : typeof keys === 'string' ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys);
        for (let k of list) if (k in s) out[k] = clone(s[k]);
        return out;
      },
      set: async obj => {
        await realTick();
        if (name === 'session') b.sessionWrites++;
        let changes = {};
        for (let k in obj) {
          changes[k] = { oldValue: clone(b.store[name][k]), newValue: clone(obj[k]) };
          b.store[name][k] = clone(obj[k]);
        }
        b.later('storage.onChanged', changes, name);
      },
      remove: async keys => { await realTick(); for (let k of [].concat(keys)) delete b.store[name][k]; }
    });
    const chrome = {
      runtime: {
        onInstalled: ev('runtime.onInstalled'), onStartup: ev('runtime.onStartup'), onMessage: ev('runtime.onMessage'),
        getManifest: () => clone(b.manifest), setUninstallURL: async () => {}
      },
      alarms: {
        onAlarm: ev('alarms.onAlarm'),
        create: (name, info) => { b.alarms.set(name, { name, ...info }); },
        get: async name => clone(b.alarms.get(name)),
        getAll: async () => [...b.alarms.values()].map(clone)
      },
      tabs: {
        onActivated: ev('tabs.onActivated'), onUpdated: ev('tabs.onUpdated'), onCreated: ev('tabs.onCreated'),
        onRemoved: ev('tabs.onRemoved'), onReplaced: ev('tabs.onReplaced'),
        query: async q => { await realTick(); return b.query(q || {}); },
        get: async id => { await realTick(); let t = b.tabs.get(id); if (!t) throw new Error('No tab with id: ' + id); return b.out(t); },
        discard: async id => { await realTick(); return b.discard(id, 'drowzy'); },
        update: async (id, props) => {
          await realTick();
          let t = b.tabs.get(id); if (!t) throw new Error('No tab with id: ' + id);
          if ('autoDiscardable' in props) t.autoDiscardable = props.autoDiscardable;
          if (props.active) b.activate(id, true);
          return b.out(t);
        },
        reload: async id => { await realTick(); b.reload(id, true); },
        create: async props => { await realTick(); return b.out(b.createTab(props, true)); },
        remove: async ids => { await realTick(); for (let id of [].concat(ids)) b.removeTab(id, true); },
        sendMessage: async (id, msg) => {
          await realTick();
          let t = b.tabs.get(id);
          if (!t || t.discarded || !t.script) throw new Error('Could not establish connection. Receiving end does not exist.');
          if (msg.action === 'checkFormData') return { hasFormData: !!t.formDirty };
          return { success: true };
        },
        group: async () => 1
      },
      storage: { sync: area('sync'), local: area('local'), session: area('session'), onChanged: ev('storage.onChanged') },
      contextMenus: { onClicked: ev('contextMenus.onClicked'), removeAll: cb => { if (cb) cb(); }, create: () => {} },
      commands: { onCommand: ev('commands.onCommand') },
      permissions: { onRemoved: ev('permissions.onRemoved'), contains: async () => b.hostPermission },
      scripting: {
        executeScript: async ({ target }) => {
          await realTick();
          if (!b.hostPermission) throw new Error('Cannot access contents of the page');
          let t = b.tabs.get(target.tabId);
          if (t) t.script = true;
          return [{}];
        },
        getRegisteredContentScripts: async filter => {
          await realTick();
          let all = [...b.contentScripts.values()];
          return clone(filter && filter.ids ? all.filter(s => filter.ids.includes(s.id)) : all);
        },
        registerContentScripts: async list => {
          await realTick();
          for (let s of list) {
            if (b.contentScripts.has(s.id)) throw new Error('Duplicate script ID ' + s.id);
            b.contentScripts.set(s.id, clone(s));
          }
        },
        unregisterContentScripts: async filter => {
          await realTick();
          for (let id of (filter && filter.ids) || [...b.contentScripts.keys()]) b.contentScripts.delete(id);
        }
      },
      i18n: { getMessage: () => '', getUILanguage: () => 'en' },
      action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {}, setBadgeTextColor: async () => {} },
      windows: { onFocusChanged: ev('windows.onFocusChanged') }
    };
    if (this.splitView) chrome.tabs.SPLIT_VIEW_ID_NONE = -1;
    const FakeDate = class extends Date {
      constructor(...a) { if (a.length) super(...a); else super(b.now); }
      static now() { return b.now; }
    };
    const ctx = {
      chrome, console,
      navigator: { userAgent: 'Mozilla/5.0 Chrome/158.0.0.0', userAgentData: { brands: [{ brand: 'Google Chrome' }] } },
      Date: FakeDate,
      setTimeout: (fn, ms) => { let id = ++w.seq; w.timers.push({ id, at: b.now + (ms || 0), fn }); return id; },
      clearTimeout: id => { w.timers = w.timers.filter(t => t.id !== id); },
      URL, Intl
    };
    vm.createContext(ctx);
    vm.runInContext(this.src, ctx, { filename: 'background.js' });
    w.ctx = ctx;
    this.worker = w;
    this.workerStarts++;
    this.lastEventAt = this.now;
    return w;
  }

  stopWorker() { this.worker = null; }

  // An event wakes a stopped worker, like Chrome does.
  async emit(name, ...args) {
    if (!this.worker) this.startWorker();
    this.lastEventAt = this.now;
    let results = (this.worker.listeners[name] || []).map(fn => fn(...args));
    await this.settle(Promise.all(results.map(r => Promise.resolve(r))));
  }

  // Events the browser raises: queued, delivered by drain().
  later(name, ...args) { this.queue.push([name, args]); }

  async drain() {
    for (let i = 0; i < 1000 && this.queue.length; i++) {
      let [name, args] = this.queue.shift();
      if (name === 'storage.onChanged' && !this.worker) continue; // nobody listening
      await this.emit(name, ...args);
    }
  }

  // Runs microtasks and due fake timers until `p` settles.
  async settle(p) {
    let done = false, err = null;
    p.then(() => { done = true; }, e => { done = true; err = e; });
    for (let i = 0; i < 100000 && !done; i++) {
      for (let j = 0; j < 5; j++) await realTick();
      if (done) break;
      let w = this.worker;
      if (w && w.timers.length) {
        w.timers.sort((a, b) => a.at - b.at);
        let t = w.timers.shift();
        if (t.at > this.now) this.now = t.at;
        t.fn();
      }
    }
    if (!done) throw new Error('settle: stuck');
    if (err) throw err;
    for (let j = 0; j < 5; j++) await realTick();
    await this.drain();
  }

  // Moves the clock forward, running worker timers that come due on the way.
  // With idleStop the worker stops 30s after its last event, as MV3 does.
  async advance(ms, { idleStop = true } = {}) {
    let end = this.now + ms;
    for (;;) {
      let w = this.worker;
      let next = w && w.timers.length ? Math.min(...w.timers.map(t => t.at)) : Infinity;
      let stopAt = w && idleStop ? this.lastEventAt + 30000 : Infinity;
      if (next <= end && next <= stopAt) {
        this.now = Math.max(this.now, next);
        w.timers.sort((a, b) => a.at - b.at);
        w.timers.shift().fn();
        for (let j = 0; j < 5; j++) await realTick();
        await this.drain();
        continue;
      }
      if (stopAt <= end) { this.now = Math.max(this.now, stopAt); this.stopWorker(); continue; }
      break;
    }
    this.now = end;
  }

  // Passes `ms`, firing the per-minute check at every whole minute.
  async run(ms, opts) {
    let end = this.now + ms;
    while (this.now < end) {
      let step = Math.min(MIN - (this.now % MIN) || MIN, end - this.now);
      await this.advance(step, opts);
      if (this.now % MIN === 0 && this.alarms.has('check-tabs')) await this.emit('alarms.onAlarm', clone(this.alarms.get('check-tabs')));
    }
  }

  // ---- browser behaviour ----

  out(t) { let o = clone(t); delete o.script; delete o.formDirty; if (!this.splitView) delete o.splitViewId; return o; }

  query(q) {
    return [...this.tabs.values()].filter(t => {
      for (let k of ['active', 'discarded', 'windowId', 'pinned', 'audible', 'status']) if (k in q && t[k] !== q[k]) return false;
      if ((q.currentWindow || q.lastFocusedWindow) && t.windowId !== this.focusedWindow) return false;
      return true;
    }).sort((x, y) => x.windowId - y.windowId || x.index - y.index).map(t => this.out(t));
  }

  createTab(props = {}, fromWorker = false) {
    let windowId = props.windowId || this.focusedWindow;
    let inWin = [...this.tabs.values()].filter(t => t.windowId === windowId);
    let t = {
      id: this.nextId++, windowId, index: inWin.length, url: props.url || 'https://example.com/',
      title: props.title || 'Page', active: false, discarded: false, status: props.status || 'complete',
      pinned: !!props.pinned, audible: false, autoDiscardable: true, splitViewId: -1,
      // Chrome gives a tab that was never brought to the front its creation time
      lastAccessed: props.lastAccessed != null ? props.lastAccessed : this.now
    };
    this.tabs.set(t.id, t);
    if (!props.silent) this.later('tabs.onCreated', this.out(t));
    if (props.active !== false) this.activate(t.id, fromWorker, props.silent);
    return t;
  }

  activate(id, fromWorker = false, silent = false) {
    let t = this.tabs.get(id);
    for (let o of this.tabs.values()) if (o.windowId === t.windowId) o.active = false;
    t.active = true;
    t.lastAccessed = this.now;
    // a split view's other half is shown too
    if (t.splitViewId >= 0) for (let o of this.tabs.values()) if (o.splitViewId === t.splitViewId) o.lastAccessed = this.now;
    if (t.discarded) { t.discarded = false; t.status = 'complete'; t.script = false; }
    if (!silent) this.later('tabs.onActivated', { tabId: id, windowId: t.windowId });
  }

  discard(id, by) {
    let t = this.tabs.get(id);
    if (!t || t.active || t.discarded) return undefined;
    t.discarded = true;
    t.status = 'unloaded';
    t.script = false;
    this.discards.push({ id, at: this.now, by });
    return this.out(t);
  }

  reload(id) {
    let t = this.tabs.get(id);
    t.discarded = false;
    t.status = 'complete';
    t.script = false;
    this.later('tabs.onUpdated', id, { status: 'complete' }, this.out(t));
  }

  removeTab(id) {
    let t = this.tabs.get(id);
    if (!t) return;
    this.tabs.delete(id);
    if (t.active) {
      let rest = [...this.tabs.values()].filter(o => o.windowId === t.windowId);
      if (rest.length) this.activate(rest[rest.length - 1].id);
    }
    this.later('tabs.onRemoved', id, { windowId: t.windowId, isWindowClosing: false });
  }

  split(a, b) {
    let id = 500 + this.nextId++;
    this.tabs.get(a).splitViewId = id;
    this.tabs.get(b).splitViewId = id;
    return id;
  }

  // ---- what a user does ----

  async click(id) { this.activate(id); await this.drain(); }
  async open(props) { let t = this.createTab(props); await this.drain(); return t.id; }
  async close(id) { this.removeTab(id); await this.drain(); }

  async message(msg, sender = {}) {
    if (!this.worker) this.startWorker();
    this.lastEventAt = this.now;
    let reply;
    let p = new Promise(res => {
      for (let fn of this.worker.listeners['runtime.onMessage'] || []) {
        let keep = fn(msg, sender, r => { reply = r; res(); });
        if (keep !== true && reply === undefined) res();
      }
    });
    await this.settle(p);
    return reply;
  }

  // Installs the extension with tabs already open, then applies settings the
  // way the popup does. The onboarding tab install opens is closed again and
  // the user is put back on `backTo`.
  async install(settings, backTo) {
    this.startWorker();
    await this.emit('runtime.onInstalled', { reason: 'install' });
    this.alarms.delete('first-run-suspend');
    await this.drain();
    for (let t of [...this.tabs.values()]) if (!/^https?:/.test(t.url)) this.removeTab(t.id);
    await this.drain();
    if (settings) {
      let s = await this.message({ action: 'getSettings' });
      await this.message({ action: 'updateSettings', settings: { ...s, ...settings } });
    }
    if (backTo) await this.click(backTo);
  }

  // Closes and reopens the browser: new worker, session storage gone, every
  // tab back under a new id with its old lastAccessed, background tabs not
  // loaded. Returns old id -> new id.
  async restartBrowser(awayMs = 5 * MIN) {
    this.stopWorker();
    this.store.session = {};
    this.queue = [];
    let old = [...this.tabs.values()].sort((a, b) => a.windowId - b.windowId || a.index - b.index);
    this.tabs.clear();
    this.now += awayMs;
    let map = {};
    for (let t of old) {
      let n = this.createTab({ url: t.url, windowId: t.windowId, active: false, silent: true, lastAccessed: t.lastAccessed, status: t.active ? 'complete' : 'unloaded', pinned: t.pinned });
      map[t.id] = n.id;
    }
    for (let t of old) if (t.active) this.activate(map[t.id], false, true);
    this.startWorker();
    await this.emit('runtime.onStartup');
    return map;
  }

  sleptAt(id) { let d = this.discards.find(x => x.id === id); return d ? d.at : null; }
  isAsleep(id) { let t = this.tabs.get(id); return !!(t && t.discarded); }
}

// Two tabs in one window, A in front, installed with the given settings.
async function twoTabs(settings, opts) {
  let b = new Browser(opts);
  let A = b.createTab({ url: 'https://a.example/', silent: true }).id;
  let B = b.createTab({ url: 'https://b.example/', active: false, silent: true }).id;
  await b.install(settings, A);
  await b.advance(1000);
  return { b, A, B };
}

module.exports = { Browser, twoTabs, MIN };
