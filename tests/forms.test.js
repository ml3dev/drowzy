// Protect tabs with forms, the worker's side: when formcheck.js is registered
// to watch pages, and what an answer of "unsaved input" does to a tab. What the
// page script itself counts as unsaved is checked in a real browser.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Browser, twoTabs, MIN } = require('./sim');

const registered = b => b.contentScripts.has('drowzy-formwatch');

test('the watch is registered only while the setting is on and page access is granted', async () => {
  let { b } = await twoTabs({ suspendAfterMinutes: 10 }, { hostPermission: true });
  assert.ok(!registered(b));
  let s = await b.message({ action: 'getSettings' });
  await b.message({ action: 'updateSettings', settings: { ...s, protectForms: true } });
  assert.ok(registered(b));
  let script = b.contentScripts.get('drowzy-formwatch');
  assert.deepEqual(script.js, ['formcheck.js']);
  assert.deepEqual(script.matches, ['http://*/*', 'https://*/*']);
  assert.equal(script.allFrames, false);
  s = await b.message({ action: 'getSettings' });
  await b.message({ action: 'updateSettings', settings: { ...s, protectForms: false } });
  assert.ok(!registered(b));
});

test('without page access nothing is registered', async () => {
  let { b } = await twoTabs({ suspendAfterMinutes: 10 }, { hostPermission: false });
  let s = await b.message({ action: 'getSettings' });
  await b.message({ action: 'updateSettings', settings: { ...s, protectForms: true } });
  assert.ok(!registered(b));
});

test('withdrawing page access turns the setting off and removes the watch', async () => {
  let { b } = await twoTabs({ suspendAfterMinutes: 10, protectForms: true }, { hostPermission: true });
  assert.ok(registered(b));
  b.hostPermission = false;
  await b.emit('permissions.onRemoved', { origins: ['<all_urls>'] });
  assert.ok(!registered(b));
  assert.equal(b.store.sync.settings.protectForms, false);
});

test('an update re-registers the watch for users who have the setting on', async () => {
  let { b } = await twoTabs({ suspendAfterMinutes: 10, protectForms: true }, { hostPermission: true });
  b.contentScripts.clear();
  b.stopWorker();
  b.startWorker();
  await b.emit('runtime.onInstalled', { reason: 'update', previousVersion: '1.7.0' });
  assert.ok(registered(b));
});

test('turned on from another computer: the watch follows the synced setting', async () => {
  let { b } = await twoTabs({ suspendAfterMinutes: 10 }, { hostPermission: true });
  let settings = { ...b.store.sync.settings, protectForms: true };
  let old = b.store.sync.settings;
  b.store.sync.settings = settings;
  await b.emit('storage.onChanged', { settings: { oldValue: old, newValue: settings } }, 'sync');
  assert.ok(registered(b));
});

test('a tab with unsaved input stays awake, says why, and sleeps once it is saved', async () => {
  let { b, A, B } = await twoTabs({ suspendAfterMinutes: 2, protectForms: true }, { hostPermission: true });
  b.tabs.get(A).formDirty = true;
  await b.click(B);
  await b.run(5 * MIN);
  assert.ok(!b.isAsleep(A), 'a tab with unsaved input was put to sleep');
  let row = (await b.message({ action: 'getTabList' })).find(t => t.id === A);
  assert.equal(row.waitReason, 'form');
  b.tabs.get(A).formDirty = false;
  await b.run(2 * MIN);
  assert.ok(b.isAsleep(A), 'the tab stayed awake after its input was saved');
});

// Time alone never lets go of a tab with unsaved input. Only the user can,
// with a second press on that tab's sleep button.
test('unsaved input: a single manual sleep is refused, "sleep anyway" works', async () => {
  let { b, A, B } = await twoTabs({ suspendAfterMinutes: 2, protectForms: true }, { hostPermission: true });
  b.tabs.get(A).formDirty = true;
  await b.click(B);
  await b.run(3 * MIN);
  assert.ok(!b.isAsleep(A));
  let first = await b.message({ action: 'suspendTab', tabId: A });
  assert.equal(first.success, false);
  assert.equal(first.reasonKey, 'suspendFailedForm');
  assert.ok(!b.isAsleep(A));
  let second = await b.message({ action: 'suspendTab', tabId: A, ignoreUnsavedInput: true });
  assert.equal(second.success, true);
  assert.ok(b.isAsleep(A));
});

test('unsaved input: Suspend Others and the timer never override it', async () => {
  let { b, A, B } = await twoTabs({ suspendAfterMinutes: 1, protectForms: true }, { hostPermission: true });
  b.tabs.get(A).formDirty = true;
  await b.click(B);
  // a flag only the popup's second press sends; Suspend Others has no such path
  let r = await b.message({ action: 'suspendOthers', ignoreUnsavedInput: true });
  assert.equal(r.count, 0);
  await b.run(30 * MIN);
  assert.ok(!b.isAsleep(A), 'a tab with unsaved input went to sleep on its own');
});

test('unsaved input: "sleep anyway" on the current tab only applies to the tab it was armed for', async () => {
  let { b, A, B } = await twoTabs({ suspendAfterMinutes: 10, protectForms: true }, { hostPermission: true });
  b.tabs.get(A).formDirty = true;
  let wrong = await b.message({ action: 'suspendCurrent', ignoreUnsavedInput: true, tabId: B });
  assert.equal(wrong.success, false);
  assert.equal(wrong.reasonKey, 'suspendFailedForm');
  assert.ok(!b.isAsleep(A) && b.tabs.get(A).active, 'the user was moved or the tab slept');
  let right = await b.message({ action: 'suspendCurrent', ignoreUnsavedInput: true, tabId: A });
  assert.equal(right.success, true);
  assert.ok(b.isAsleep(A));
});
