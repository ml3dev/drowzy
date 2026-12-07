// Test helper for tests/browser. Records tab events with wall-clock times, and
// is what the harness uses to open and switch tabs: chrome.tabs.update fires
// the same tabs.onActivated event a click on the tab strip does. The harness
// stays attached to this worker for the whole run, which keeps it alive.
self.LOG = [];

function log(ev, data) {
  self.LOG.push(Object.assign({ t: Date.now(), ev: ev }, data));
}

chrome.tabs.onActivated.addListener(function(info) { log('activated', { id: info.tabId, win: info.windowId }); });
chrome.tabs.onUpdated.addListener(function(id, change, tab) {
  if ('discarded' in change || 'status' in change) log('updated', { id: id, change: change, url: tab.url });
});
chrome.tabs.onReplaced.addListener(function(added, removed) { log('replaced', { added: added, removed: removed }); });
chrome.tabs.onRemoved.addListener(function(id) { log('removed', { id: id }); });

self.snap = async function() {
  return (await chrome.tabs.query({})).map(function(t) {
    return { id: t.id, url: t.url, active: t.active, discarded: t.discarded, status: t.status, lastAccessed: t.lastAccessed, win: t.windowId };
  });
};
