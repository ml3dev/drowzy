// The pass 30 seconds after install that sleeps tabs left long ago.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Browser, MIN } = require('./sim');

test('first-run pass skips the tab used right before installing', async () => {
  let b = new Browser();
  let start = b.now;
  // brought to the front 40, 30 and 20 minutes ago; the last one was in use
  // until the user opened the store page a minute ago
  let old1 = b.createTab({ url: 'https://old1.example/', silent: true, active: false, lastAccessed: start - 40 * MIN }).id;
  let old2 = b.createTab({ url: 'https://old2.example/', silent: true, active: false, lastAccessed: start - 30 * MIN }).id;
  let working = b.createTab({ url: 'https://work.example/', silent: true, active: false, lastAccessed: start - 20 * MIN }).id;
  let store = b.createTab({ url: 'https://store.example/', silent: true }).id;
  b.startWorker();
  await b.emit('runtime.onInstalled', { reason: 'install' });
  await b.drain();
  for (let t of [...b.tabs.values()]) if (!/^https?:/.test(t.url)) b.removeTab(t.id);
  await b.drain();
  await b.click(store);
  await b.advance(30000);
  await b.emit('alarms.onAlarm', { name: 'first-run-suspend' });
  assert.ok(b.isAsleep(old1) && b.isAsleep(old2), 'long idle tabs were not slept');
  assert.ok(!b.isAsleep(working), 'the tab in use until a minute ago was slept');
  assert.ok(!b.isAsleep(store));
});

test('first-run pass skips the visible half of a split view', async () => {
  let b = new Browser();
  let start = b.now;
  let left = b.createTab({ url: 'https://left.example/', silent: true, active: false, lastAccessed: start - 40 * MIN }).id;
  // the most recently used inactive tab, which the pass leaves for its own reason
  b.createTab({ url: 'https://other.example/', silent: true, active: false, lastAccessed: start - 30 * MIN });
  let older = b.createTab({ url: 'https://older.example/', silent: true, active: false, lastAccessed: start - 50 * MIN }).id;
  let front = b.createTab({ url: 'https://front.example/', silent: true }).id;
  b.split(front, left);
  b.startWorker();
  await b.emit('runtime.onInstalled', { reason: 'install' });
  await b.drain();
  for (let t of [...b.tabs.values()]) if (!/^https?:/.test(t.url)) b.removeTab(t.id);
  await b.drain();
  await b.click(front);
  // the split has been on screen for 40 minutes: Chrome last brought the
  // other half to the front back then
  b.tabs.get(left).lastAccessed = start - 40 * MIN;
  await b.emit('alarms.onAlarm', { name: 'first-run-suspend' });
  assert.ok(!b.isAsleep(left), 'the visible split pane was slept');
  assert.ok(b.isAsleep(older), 'a long idle tab outside the split was not slept');
});
