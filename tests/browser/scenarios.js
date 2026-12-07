// Timer scenarios. Each opens its own browser through a Run (see run.js).
'use strict';

const { sleep } = require('./lib');

const sec = ms => (ms / 1000).toFixed(1) + 's';

// GitHub #5: a tab in use for longer than the timer, then the user switches
// away. It should get the whole timer from that moment. --timer sets the timer
// (default 2 minutes; the report had 10).
async function issue5(r, o, { prefs, label } = {}) {
  let timer = o.timer || 2;
  await r.start({ prefs });
  await r.settings({ suspendAfterMinutes: timer, enableAutoSuspend: true });
  await r.open('A', true); await r.open('B', false);
  await sleep(1500);
  await r.go('A');
  let before = await r.stats();
  r.say('A in use for ' + (timer + 1) + ' min');
  await sleep((timer + 1) * o.MIN);
  let a = await r.tab('A');
  r.check('A is still awake while in use', a && !a.discarded);
  let lastAccessed = a.lastAccessed;
  let left = await r.go('B');
  await sleep(300);
  // what the browser itself reports; 1.7.0 relied on it
  r.say('tab.lastAccessed ' + ((await r.tab('A')).lastAccessed === lastAccessed ? 'did not change' : 'changed') + ' when A was left');
  let at = await r.waitAsleep('A', (timer * 60 + 80) * 1000);
  r.check((label || 'A') + ' sleeps ' + timer + ' min after it was left', o.sleptOnTime(at, left, timer), at ? 'slept ' + sec(at - left) + ' after leaving' : 'did not sleep');
  r.check('Drowzy did the discard (its own count went up)', (await r.stats()) > before);
}

module.exports = {
  issue5: {
    about: 'a tab used longer than the timer gets the whole timer after you leave it (GitHub #5)',
    minutes: o => 2 * (o.timer || 2) + 3,
    run: (r, o) => issue5(r, o)
  },

  memsaver: {
    about: 'the issue5 flow with Chrome\'s Memory Saver turned on in the profile',
    minutes: o => 2 * (o.timer || 2) + 3,
    run: (r, o) => issue5(r, o, {
      prefs: { performance_tuning: { high_efficiency_mode: { enabled: true, state: 2, aggressiveness: 2, time_before_discard_in_minutes: 1 } } },
      label: 'with Memory Saver on, A'
    })
  },

  repeat: {
    about: 'switching back and forth between two tabs, then staying away',
    minutes: () => 7,
    async run(r, o) {
      await r.start();
      await r.settings({ suspendAfterMinutes: 2 });
      await r.open('A', true); await r.open('B', false); await sleep(1500);
      for (let i = 0; i < 9; i++) { await r.go(i % 2 ? 'A' : 'B'); await sleep(20000); }
      await r.go('A'); await sleep(20000);
      r.check('nothing slept while in use', !(await r.asleep('A')) && !(await r.asleep('B')));
      let left = await r.go('B');
      let at = await r.waitAsleep('A', 200000);
      r.check('A sleeps 2 min after it was last left', o.sleptOnTime(at, left, 2), at ? 'slept ' + sec(at - left) + ' after leaving' : 'did not sleep');
    }
  },

  wake: {
    about: 'a sleeping tab is woken by viewing it, used, and left again',
    minutes: () => 9,
    async run(r, o) {
      await r.start();
      await r.settings({ suspendAfterMinutes: 2 });
      await r.open('A', true); await r.open('B', false);
      r.check('setup: B goes to sleep', !!(await r.waitAsleep('B', 240000)));
      await r.go('B');
      await sleep(150000);
      let left = await r.go('A');
      let at = await r.waitAsleep('B', 200000);
      r.check('B, woken and used for 150s, sleeps 2 min after it was left', o.sleptOnTime(at, left, 2), at ? 'slept ' + sec(at - left) + ' after leaving' : 'did not sleep');
    }
  },

  timerchange: {
    about: 'lowering and raising the timer with tabs open, and changing it with tabs asleep',
    minutes: () => 8,
    async run(r, o) {
      await r.start();
      await r.settings({ suspendAfterMinutes: 10 });
      await r.open('A', true); await r.open('B', false); await r.open('C', false); await sleep(1500);
      await r.go('B');
      await sleep(150000);
      let changed = Date.now();
      let s = await r.settings({ suspendAfterMinutes: 2 });
      r.check('the new timer is stored', s.suspendAfterMinutes === 2, 'stored ' + s.suspendAfterMinutes);
      let at = await r.waitAsleep('A', 90000);
      r.check('lowered below A\'s idle time: A sleeps at the next check', at && at - changed <= 65000, at ? 'slept ' + sec(at - changed) + ' after the change' : 'did not sleep');
      let left = await r.go('C');
      await sleep(70000);
      await r.settings({ suspendAfterMinutes: 5 });
      let bAt = await r.waitAsleep('B', 130000);
      r.check('raised to 5 min: B waits for the new timer', !bAt, bAt ? 'slept ' + sec(bAt - left) + ' after leaving' : 'awake 200s after leaving');
      let before = await r.stats();
      await r.settings({ suspendAfterMinutes: 60 });
      await sleep(65000);
      r.check('changed while A sleeps: A stays asleep and nothing else is put to sleep', (await r.asleep('A')) && (await r.stats()) === before);
    }
  },

  manual: {
    about: 'Suspend this tab and Suspend Others ignore the timer',
    minutes: () => 1,
    async run(r) {
      await r.start();
      await r.settings({ suspendAfterMinutes: 10 });
      await r.open('A', true); await r.open('B', false); await sleep(1500);
      let before = await r.stats();
      await r.go('B'); await sleep(2000);
      let res = await r.worker(`handleMessage({ action: 'suspendTab', tabId: ${(await r.tab('A')).id} })`);
      r.check('a tab left 2 seconds ago can be put to sleep by hand', res.success && (await r.asleep('A')), JSON.stringify(res));
      await r.go('A'); await sleep(2000);
      let res2 = await r.worker(`handleMessage({ action: 'suspendOthers' })`);
      r.check('Suspend Others puts B to sleep', res2.count === 1 && (await r.asleep('B')), JSON.stringify(res2));
      r.check('both are counted', (await r.stats()) - before === 2);
    }
  },

  split: {
    about: 'both halves of a split view stay awake while on screen (Chrome 140 and later)',
    minutes: () => 5,
    async run(r, o) {
      await r.start();
      if (!(await r.obs.eval(`typeof chrome.tabs.createSplit === 'function'`))) {
        r.skip('split view', 'this browser has no chrome.tabs.createSplit, nothing tested');
        return;
      }
      await r.settings({ suspendAfterMinutes: 1 });
      await r.open('A', true); await r.open('B', false); await r.open('C', false); await sleep(1500);
      await r.obs.eval(`chrome.tabs.createSplit([${(await r.tab('A')).id}, ${(await r.tab('B')).id}])`);
      await r.go('A');
      let at = await r.waitAsleep('B', 170000);
      r.check('the half that is not active stays awake (1 min timer)', !at, at ? 'slept after ' + sec(at - r.t0) : 'awake 170s');
      let list = await r.worker(`getTabList(${(await r.tab('A')).win})`);
      let row = list.find(x => x.url.endsWith('/B'));
      r.check('the tab list shows it as Active', row && row.status === 'protected' && row.protectReason === 'Active tab', JSON.stringify(row && { status: row.status, protectReason: row.protectReason }));
      let left = await r.go('C');
      let atA = await r.waitAsleep('A', 170000), atB = await r.waitAsleep('B', 30000);
      r.check('leaving the split: both halves sleep 1 min later', o.sleptOnTime(atA, left, 1) && o.sleptOnTime(atB, left, 1), 'A ' + (atA ? sec(atA - left) : 'never') + ', B ' + (atB ? sec(atB - left) : 'never'));
    }
  },

  race: {
    about: 'a tab woken in the background keeps its fresh timer across a worker restart',
    minutes: () => 7,
    async run(r) {
      await r.start();
      await r.settings({ suspendAfterMinutes: 2 });
      await r.open('X', true); await sleep(1500);
      await r.open('A', true); await r.open('B', false);
      r.check('setup: X goes to sleep', !!(await r.waitAsleep('X', 200000)));
      // what Wake All does: a reload in the background
      await r.obs.eval(`chrome.tabs.reload(${(await r.tab('X')).id}).then(() => 1)`);
      let woke = Date.now();
      await r.waitLoaded('X');
      let stopped = false;
      while (Date.now() - woke < 90000) {
        if (!(await r.workerRunning())) { stopped = true; break; }
        await sleep(500);
      }
      r.check('Drowzy\'s worker stopped on its own', stopped, stopped ? sec(Date.now() - woke) + ' after the wake' : 'still running after 90s');
      // a tab switch is the first thing the new worker hears about
      await r.go('B');
      let at = await r.waitAsleep('X', 160000 - (Date.now() - woke));
      r.check('X stays awake for the whole 2 min timer after waking', !at, at ? 'slept again ' + sec(at - woke) + ' after waking' : 'awake 160s after waking');
    }
  },

  restart: {
    about: 'stand-in for a browser restart: session storage wiped, worker stopped, onStartup run',
    minutes: () => 7,
    async run(r, o) {
      await r.start();
      await r.settings({ suspendAfterMinutes: 2 });
      await r.open('A', true); await r.open('B', false); await r.open('C', false); await sleep(1500);
      await r.go('A'); await sleep(5000);
      await r.worker(`chrome.storage.session.clear().then(() => 1)`);
      let start = Date.now(), stopped = false;
      while (Date.now() - start < 90000) {
        if (!(await r.workerRunning())) { stopped = true; break; }
        await sleep(500);
      }
      r.check('the worker stopped after the wipe', stopped);
      let map = await r.worker(`(async () => { await onStartup(); return (await chrome.storage.session.get('activeTabByWindow')).activeTabByWindow; })()`);
      r.check('onStartup recorded the tab in front', map && Object.values(map).includes((await r.tab('A')).id), JSON.stringify(map));
      await sleep(150000);
      r.check('A is still awake while in use', !(await r.asleep('A')));
      let left = await r.go('C');
      let at = await r.waitAsleep('A', 200000);
      r.check('A, used 150s after the restart, sleeps 2 min after it was left', o.sleptOnTime(at, left, 2), at ? 'slept ' + sec(at - left) + ' after leaving' : 'did not sleep');
    }
  }
};
