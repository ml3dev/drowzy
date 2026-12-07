// Auto-suspend timing. Run with: node --test tests/
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Browser, twoTabs, MIN } = require('./sim');

// A tab is checked once a minute, so it sleeps between `timer` and `timer` plus
// one minute (plus the 2.5 second warning) after the user leaves it.
function assertSleptOnTime(b, id, leftAt, timer, what) {
  let at = b.sleptAt(id);
  assert.ok(at !== null, `${what}: never went to sleep`);
  let after = (at - leftAt) / 1000;
  assert.ok(after >= timer * 60, `${what}: slept ${after}s after it was left, before the ${timer} min timer`);
  assert.ok(after <= timer * 60 + 65, `${what}: slept ${after}s after it was left, well after the ${timer} min timer`);
}

// GitHub #5: a tab in use for longer than the timer went to sleep within a
// minute of switching away from it.
for (let [timer, usedMin, restarts] of [[10, 15, false], [10, 15, true], [10, 4, true], [2, 3, true], [1, 5, true]]) {
  test(`#5: tab used ${usedMin} min, timer ${timer} min${restarts ? ', worker restarting' : ''}`, async () => {
    let { b, A, B } = await twoTabs({ suspendAfterMinutes: timer });
    await b.run(usedMin * MIN, { idleStop: restarts });
    await b.advance(17000, { idleStop: restarts });
    assert.equal(b.sleptAt(A), null, 'the tab in use was put to sleep');
    let leftAt = b.now;
    await b.click(B);
    await b.run((timer + 2) * MIN, { idleStop: restarts });
    assertSleptOnTime(b, A, leftAt, timer, 'A');
    if (restarts) assert.ok(b.workerStarts > usedMin, 'the worker did not actually restart');
  });
}

test('switching back and forth, then staying away', async () => {
  let { b, A, B } = await twoTabs({ suspendAfterMinutes: 10 });
  for (let i = 0; i < 24; i++) { await b.run(30000); await b.click(i % 2 ? A : B); }
  await b.run(20000);
  assert.equal(b.discards.length, 0, 'a tab slept while the user kept coming back to it');
  let leftAt = b.now;
  await b.click(B);
  await b.run(12 * MIN);
  assertSleptOnTime(b, A, leftAt, 10, 'A');
});

test('woken by viewing it, used, left again', async () => {
  let { b, A, B } = await twoTabs({ suspendAfterMinutes: 10 });
  await b.click(B);
  await b.run(12 * MIN);
  assert.ok(b.isAsleep(A));
  b.discards = [];
  await b.click(A);
  await b.run(3 * MIN + 10000);
  let leftAt = b.now;
  await b.click(B);
  await b.run(12 * MIN);
  assertSleptOnTime(b, A, leftAt, 10, 'A after waking');
});

// The worker-restart race: a clock reset by anything other than viewing the
// tab was lost when the next thing to wake the worker was a tab switch.
async function resetThenRestart(reset) {
  let b = new Browser();
  let A = b.createTab({ url: 'https://a.example/', silent: true }).id;
  let B = b.createTab({ url: 'https://b.example/', active: false, silent: true }).id;
  let C = b.createTab({ url: 'https://c.example/', active: false, silent: true }).id;
  await b.install({ suspendAfterMinutes: 2 }, A);
  let resetAt = await reset(b, { A, B, C });
  await b.advance(40000);
  assert.equal(b.worker, null, 'the worker did not stop');
  await b.click(C);
  await b.run(3 * MIN);
  let at = b.sleptAt(B);
  assert.ok(at === null || at - resetAt >= 2 * MIN, `B slept ${(at - resetAt) / 1000}s after its clock was reset, timer 2 min`);
}

test('Wake All survives a worker restart', () => resetThenRestart(async (b, { B }) => {
  await b.run(4 * MIN);
  assert.ok(b.isAsleep(B));
  b.discards = [];
  await b.message({ action: 'unsuspendAll' });
  return b.now;
}));

test('Allow sleep survives a worker restart', () => resetThenRestart(async (b, { B }) => {
  await b.message({ action: 'setKeepAwake', tabId: B, on: true });
  await b.run(5 * MIN);
  assert.ok(!b.isAsleep(B), 'a held tab slept');
  await b.message({ action: 'setKeepAwake', tabId: B, on: false });
  return b.now;
}));

test('"Not now" on the warning banner survives a worker restart', () => resetThenRestart(async (b, { B }) => {
  await b.run(90000);
  let reply = await b.message({ action: 'keepTabAwake' }, { tab: { id: B } });
  assert.equal(reply.success, true);
  return b.now;
}));

test('a background page load restarts the clock, also across a worker restart', () => resetThenRestart(async (b, { B }) => {
  await b.run(90000);
  b.reload(B);
  await b.drain();
  return b.now;
}));

test('timer lowered: tabs already idle longer sleep at the next check', async () => {
  let { b, A, B } = await twoTabs({ suspendAfterMinutes: 10 });
  await b.click(B);
  await b.run(6 * MIN + 10000);
  let s = await b.message({ action: 'getSettings' });
  await b.message({ action: 'updateSettings', settings: { ...s, suspendAfterMinutes: 5 } });
  let changedAt = b.now;
  await b.run(2 * MIN);
  assert.ok(b.sleptAt(A) !== null && b.sleptAt(A) - changedAt <= 65000);
});

test('timer raised: tabs wait for the new timer', async () => {
  let { b, A, B } = await twoTabs({ suspendAfterMinutes: 5 });
  await b.click(B);
  let leftAt = b.now;
  await b.run(3 * MIN);
  let s = await b.message({ action: 'getSettings' });
  await b.message({ action: 'updateSettings', settings: { ...s, suspendAfterMinutes: 10 } });
  await b.run(9 * MIN);
  assertSleptOnTime(b, A, leftAt, 10, 'A');
});

test('timer changed while tabs sleep: nothing wakes, nothing else changes', async () => {
  let b = new Browser();
  let A = b.createTab({ url: 'https://a.example/', silent: true }).id;
  let B = b.createTab({ url: 'https://b.example/', active: false, silent: true }).id;
  let C = b.createTab({ url: 'https://c.example/', active: false, silent: true }).id;
  await b.install({ suspendAfterMinutes: 2 }, A);
  await b.run(4 * MIN);
  assert.ok(b.isAsleep(B) && b.isAsleep(C));
  let s = await b.message({ action: 'getSettings' });
  await b.message({ action: 'updateSettings', settings: { ...s, suspendAfterMinutes: 60 } });
  await b.run(3 * MIN);
  assert.ok(b.isAsleep(B) && b.isAsleep(C));
  assert.equal(b.discards.length, 2);
  let stored = (await b.message({ action: 'getSettings' })).suspendAfterMinutes;
  assert.equal(stored, 60);
});

test('countdown in the tab list starts when the tab is left', async () => {
  let { b, A, B } = await twoTabs({ suspendAfterMinutes: 10 });
  await b.run(15 * MIN);
  await b.click(B);
  await b.advance(40000);
  let list = await b.message({ action: 'getTabList' });
  let a = list.find(t => t.id === A);
  assert.equal(a.status, 'idle');
  assert.equal(a.timeLeft, 10, 'a tab left 40 seconds ago should show about 10 minutes left');
});

test('Suspend Others still sleeps a tab left seconds ago', async () => {
  let { b, A, B } = await twoTabs({ suspendAfterMinutes: 10 });
  await b.click(B);
  let r = await b.message({ action: 'suspendOthers' });
  assert.equal(r.count, 1);
  assert.ok(b.isAsleep(A));
});

test('browser restart: the restored front tab gets the full timer after it is left', async () => {
  let { b, A, B } = await twoTabs({ suspendAfterMinutes: 5 });
  await b.run(3 * MIN);
  let ids = await b.restartBrowser();
  await b.run(7 * MIN);
  assert.ok(!b.isAsleep(ids[A]), 'the tab in front was put to sleep');
  let leftAt = b.now;
  await b.click(ids[B]);
  await b.run(7 * MIN);
  assertSleptOnTime(b, ids[A], leftAt, 5, 'restored A');
});

test('browser restart: background tabs are swept, the front tab is not', async () => {
  let b = new Browser();
  let A = b.createTab({ url: 'https://a.example/', silent: true }).id;
  let B = b.createTab({ url: 'https://b.example/', active: false, silent: true }).id;
  await b.install({ suspendAfterMinutes: 30, suspendOnStartup: true }, A);
  let ids = await b.restartBrowser();
  b.alarms.get('startup-suspend');
  await b.advance(30000);
  await b.emit('alarms.onAlarm', { name: 'startup-suspend' });
  assert.ok(b.isAsleep(ids[B]), 'the restored background tab was not swept');
  assert.ok(!b.isAsleep(ids[A]));
});

test('extension turned back on mid-session: the first switch still starts the left tab\'s clock', async () => {
  let { b, A, B } = await twoTabs({ suspendAfterMinutes: 10 });
  await b.run(15 * MIN);
  // what Chrome does when an extension is disabled and enabled again
  b.stopWorker();
  b.store.session = {};
  let leftAt = b.now;
  await b.click(B);
  await b.run(12 * MIN);
  assertSleptOnTime(b, A, leftAt, 10, 'A');
});

test('closing the tab in front does not bring its clock back', async () => {
  let b = new Browser();
  let A = b.createTab({ url: 'https://a.example/', silent: true }).id;
  let B = b.createTab({ url: 'https://b.example/', active: false, silent: true }).id;
  await b.install({ suspendAfterMinutes: 10 }, A);
  await b.close(A);
  await b.run(2 * MIN);
  let stored = b.store.session.tabTimestamps || {};
  assert.ok(!(A in stored), 'a closed tab is still tracked');
  assert.ok(b.tabs.get(B).active);
});

test('the computer sleeping: time away counts, the tab in front is never slept', async () => {
  let { b, A, B } = await twoTabs({ suspendAfterMinutes: 10 });
  await b.click(B);
  await b.run(2 * MIN);
  // lid closed for an hour: no events, then the overdue alarm fires
  b.stopWorker();
  b.now += 60 * MIN;
  await b.run(MIN);
  assert.ok(b.isAsleep(A));
  assert.ok(!b.isAsleep(B));
});

test('quiet minutes write nothing to session storage', async () => {
  let { b } = await twoTabs({ suspendAfterMinutes: 60 });
  await b.run(3 * MIN);
  let before = b.sessionWrites;
  await b.run(10 * MIN);
  assert.equal(b.sessionWrites - before, 0, 'the per-minute check wrote to session storage with nothing to record');
});

test('an update keeps every setting and saved session', async () => {
  let b = new Browser();
  b.createTab({ url: 'https://a.example/', silent: true });
  let settings = {
    suspendAfterMinutes: 10, whitelist: ['mail.example', 'docs.example/notes/*'], enableAutoSuspend: true,
    protectPinned: false, protectAudio: true, protectForms: false, suspendOnStartup: false,
    markSuspendedTabs: true, markPrefix: '😴'
  };
  let sessions = [{ id: 'session_1', name: 'Work', createdAt: 1, groups: {}, tabs: [{ url: 'https://a.example/', title: 'A', favIconUrl: '', pinned: false, groupId: -1 }] }];
  let stats = { totalTabsSuspended: 42, totalTabsSuspendedToday: 3, todayDate: '2026-12-06', installDate: 1 };
  b.store.sync.settings = JSON.parse(JSON.stringify(settings));
  b.store.local.drowzy_sessions = JSON.parse(JSON.stringify(sessions));
  b.store.local.drowzy_stats = JSON.parse(JSON.stringify(stats));
  b.store.local.drowzy_lastChangelogVersion = '1.7.0';
  b.hostPermission = true;
  b.startWorker();
  await b.emit('runtime.onInstalled', { reason: 'update', previousVersion: '1.7.0' });
  assert.deepEqual(b.store.sync.settings, settings);
  assert.deepEqual(b.store.local.drowzy_sessions, sessions);
  assert.deepEqual(b.store.local.drowzy_stats, stats);
  assert.ok(![...b.tabs.values()].some(t => /changelog/.test(t.url)), 'What\'s New opened by itself');
});
