// Split view: both halves are on screen, only one is the active tab.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Browser, MIN } = require('./sim');

async function splitSetup(timer) {
  let b = new Browser();
  let A = b.createTab({ url: 'https://a.example/', silent: true }).id;
  let B = b.createTab({ url: 'https://b.example/', active: false, silent: true }).id;
  let C = b.createTab({ url: 'https://c.example/', active: false, silent: true }).id;
  await b.install({ suspendAfterMinutes: timer }, A);
  b.split(A, B);
  await b.click(A);
  return { b, A, B, C };
}

test('the other half of a split view is not put to sleep while on screen', async () => {
  let { b, B } = await splitSetup(1);
  await b.run(10 * MIN);
  assert.ok(!b.isAsleep(B), 'the visible split pane was put to sleep');
});

test('moving between the two halves keeps both awake', async () => {
  let { b, A, B } = await splitSetup(1);
  await b.run(3 * MIN);
  await b.click(B);
  await b.run(3 * MIN);
  await b.click(A);
  await b.run(3 * MIN);
  assert.ok(!b.isAsleep(A) && !b.isAsleep(B));
});

test('leaving the split starts both clocks', async () => {
  let { b, A, B, C } = await splitSetup(5);
  await b.run(12 * MIN);
  let leftAt = b.now;
  await b.click(C);
  await b.run(7 * MIN);
  for (let id of [A, B]) {
    let at = b.sleptAt(id);
    assert.ok(at !== null, 'a half never slept after the split was left');
    assert.ok(at - leftAt >= 5 * MIN, `a half slept ${(at - leftAt) / 1000}s after the split was left, timer 5 min`);
  }
});

test('Suspend Others and the tab list leave the visible half alone', async () => {
  let { b, B, C } = await splitSetup(10);
  let list = await b.message({ action: 'getTabList' });
  let row = list.find(t => t.id === B);
  assert.equal(row.status, 'protected');
  assert.equal(row.protectReason, 'Active tab');
  let status = await b.message({ action: 'getStatus' });
  assert.equal(status.protectedCount, 2);
  let r = await b.message({ action: 'suspendOthers' });
  assert.ok(!b.isAsleep(B));
  assert.ok(b.isAsleep(C));
  assert.equal(r.total, 1);
});

test('asking to sleep the visible half explains why it stays awake', async () => {
  let { b, B } = await splitSetup(10);
  let r = await b.message({ action: 'suspendTab', tabId: B });
  assert.equal(r.success, false);
  assert.equal(r.reasonKey, 'activeWontSuspend');
});

test('Suspend this tab on a split half moves to a tab outside the split', async () => {
  let { b, A, B, C } = await splitSetup(10);
  let r = await b.message({ action: 'suspendCurrent' });
  assert.equal(r.success, true);
  assert.ok(b.isAsleep(A));
  assert.ok(b.tabs.get(C).active, 'it switched to the other half of the split');
  assert.ok(!b.isAsleep(B));
});

test('browsers without split view behave as before', async () => {
  let b = new Browser({ splitView: false });
  let A = b.createTab({ url: 'https://a.example/', silent: true }).id;
  let B = b.createTab({ url: 'https://b.example/', active: false, silent: true }).id;
  await b.install({ suspendAfterMinutes: 2 }, A);
  await b.run(4 * MIN);
  assert.ok(b.isAsleep(B));
  assert.ok(!b.isAsleep(A));
});
