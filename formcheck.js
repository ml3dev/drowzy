// content script -- form data check + tab title marking
//
// Arrives one of two ways. While Protect tabs with forms is on, the worker
// registers it to load at the start of every http and https page, so it sees
// edits as they happen. Otherwise, and in pages that were already open, it is
// injected on demand right before a tab would sleep.

// Guard against double-injection (service worker restart re-injects). Keyed
// to the version: after an update, a copy left behind by the old version can
// no longer talk to the extension, and a plain true/false guard would let it
// block the new copy, so the form check would get no answer and read "clean".
var _drowzyVersion = '';
try { _drowzyVersion = chrome.runtime.getManifest().version; } catch {}
if (window._drowzyFormcheckLoaded !== _drowzyVersion) {
window._drowzyFormcheckLoaded = _drowzyVersion;

chrome.runtime.onMessage.addListener(function(msg, sender, sendResponse) {
  if (msg.action === 'checkFormData') {
    sendResponse({ hasFormData: hasUnsavedFormData() });
  } else if (msg.action === 'markSuspended') {
    markTitle(msg.prefix || chrome.i18n.getMessage('markSuspendedPrefix') || '[zzz] ');
    sendResponse({ success: true });
  } else if (msg.action === 'unmarkSuspended') {
    unmarkTitle();
    sendResponse({ success: true });
  } else if (msg.action === 'suspendWarning') {
    showSuspendWarning();
    sendResponse({ success: true });
  }
});

// What this copy of the script did to the title: the prefix, the title it found
// and the title it left. Taking the mark off puts back exactly what it found, and
// only while the title is still exactly what it left. Anything else is the page's
// own text, even if it starts with the same characters, and is not ours to edit.
// The title is read back after writing it because the browser collapses whitespace:
// an empty title plus a prefix reads back without the trailing space.
var titleMark = null;

function markTitle(prefix) {
  if (titleMark && titleMark.left === document.title) {
    if (titleMark.prefix === prefix) return;
    unmarkTitle();
  }
  titleMark = null;
  var found = document.title;
  // a page whose own title already starts this way does not get a second copy
  if (found.startsWith(prefix)) return;
  document.title = prefix + found;
  titleMark = { prefix: prefix, found: found, left: document.title };
}

function unmarkTitle() {
  if (titleMark && titleMark.left === document.title) document.title = titleMark.found;
  titleMark = null;
}

function showSuspendWarning() {
  // a banner on a hidden tab is theater - the user can't see it. only render
  // when the tab is actually visible. when hidden, the suspend goes through
  // silently (which the user already wasn't paying attention to).
  if (document.visibilityState !== 'visible') return;
  if (!document.body || document.getElementById('drowzy-suspend-warning')) return;

  var el = document.createElement('div');
  el.id = 'drowzy-suspend-warning';
  el.setAttribute('role', 'alert');
  el.style.cssText = 'position:fixed;top:0;left:0;right:0;padding:8px 14px;background:rgba(167,139,250,0.97);color:#fff;font:13px -apple-system,system-ui,sans-serif;text-align:center;z-index:2147483647;transition:opacity 0.3s;display:flex;align-items:center;justify-content:center;gap:12px;box-shadow:0 2px 8px rgba(0,0,0,0.15);';

  var bannerText = document.createElement('span');
  bannerText.textContent = chrome.i18n.getMessage('suspendWarningText') || 'Suspending tab soon...';
  bannerText.style.cssText = 'cursor:pointer;';
  bannerText.title = chrome.i18n.getMessage('clickToDismiss') || 'Click to dismiss';
  bannerText.addEventListener('click', function() { if (el.parentNode) el.remove(); });

  var keepBtn = document.createElement('button');
  // "Not now", not "Keep awake": this only defers the one imminent suspend by
  // bumping the tab's idle timer. The real open-ended hold is "Keep this tab
  // awake" in the popup, and two controls with the same name doing different
  // things is exactly the confusion this release is trying to remove.
  keepBtn.textContent = chrome.i18n.getMessage('bannerNotNow') || 'Not now';
  keepBtn.style.cssText = 'background:#fff;color:#7c3aed;border:none;padding:4px 12px;border-radius:4px;font:600 12px -apple-system,system-ui,sans-serif;cursor:pointer;';
  keepBtn.addEventListener('click', function(e) {
    e.stopPropagation();
    // tells background to bump this tab's timestamp + skip the imminent discard
    try { chrome.runtime.sendMessage({ action: 'keepTabAwake' }); } catch {}
    if (el.parentNode) el.remove();
  });

  el.appendChild(bannerText);
  el.appendChild(keepBtn);
  document.body.appendChild(el);
  // background discards ~2500ms after warning, so the banner lifetime is bounded
  // by the tab itself unloading. fade slightly before discard so it's not jarring.
  setTimeout(function() { el.style.opacity = '0'; }, 2200);
  setTimeout(function() { if (el.parentNode) el.remove(); }, 2700);
}

// Unsaved input
//
// The worker asks one question before a tab sleeps: does it have input that
// would be lost? Nothing typed is ever stored, logged or sent anywhere to
// answer it. What is kept here is a short list of references to the fields
// someone edited, and a field is looked at only when the question is asked, to
// see whether it still differs from what the page started with. The answer
// that leaves this page is a plain yes or no.
//
// Input stops holding a tab when there is evidence it is no longer at risk: it
// was sent, submitted, reset, cleared or put back the way it was, or its field
// is gone from the page. Time alone never lets it go. An editor that saves on
// its own and keeps the text on screen therefore holds its tab until the user
// says otherwise: the tab list shows why it is awake, and pressing its sleep
// button twice puts it to sleep anyway (ignoreUnsavedInput in background.js).

// A copy registered while Protect tabs with forms is on starts before the page
// is parsed and sees every edit. A copy injected into a page that was already
// open missed whatever was typed before it arrived.
var _seenFromStart = document.readyState === 'loading';

// A page the browser brought back from history: a restored session, back or
// forward, or a sleeping tab waking up. Chrome refills ordinary text fields in
// such a page with what was typed before, and no input event says so, so the
// refilled text would otherwise read as nothing typed. Chrome reports all of
// these loads as 'back_forward'; a plain reload, which refills nothing, is
// 'reload'. Only the navigation type is read here, nothing about the page.
var _historyLoad = (function() {
  try {
    var nav = performance.getEntriesByType('navigation')[0];
    return !!nav && nav.type === 'back_forward';
  } catch (e) { return false; }
})();

// Edited fields, most recent last. References only. When the list grows long,
// fields that are gone or settled are dropped first, so a field that still
// holds unsaved input is only ever dropped on a page with hundreds of them.
var _edited = [];
var EDITED_MAX = 256;

// Inputs that never hold a tab. A search query is not work anyone loses, and
// sliders are mostly players and zoom controls rather than form fields.
var SKIP_TYPES = { search: 1, hidden: 1, submit: 1, button: 1, reset: 1, image: 1, range: 1 };
var TEXT_TYPES = { text: 1, email: 1, url: 1, tel: 1, password: 1, number: 1 };
var CHOICE_TYPES = { checkbox: 1, radio: 1, file: 1, color: 1, date: 1, 'datetime-local': 1, month: 1, time: 1, week: 1 };

function isSearchField(el) {
  var role = (el.getAttribute('role') || '').toLowerCase();
  if (role === 'searchbox' || role === 'combobox') return true;
  return !!(el.closest && el.closest('[role="search"], search'));
}

// 'text' for anything typed into, which counts wherever it is. 'choice' for
// checkboxes, radios, menus, files, dates and colours, which count only inside
// a form: outside one they are usually page controls (a sort order, a menu
// toggle) rather than something being filled in. null for the rest.
function fieldKind(el) {
  if (el.isContentEditable) return 'text';
  var tag = el.tagName;
  if (tag === 'TEXTAREA') return isSearchField(el) ? null : 'text';
  if (tag === 'SELECT') return el.form ? 'choice' : null;
  if (tag !== 'INPUT') return null;
  var type = el.type;
  if (SKIP_TYPES[type]) return null;
  if (TEXT_TYPES[type] || !CHOICE_TYPES[type]) return isSearchField(el) ? null : 'text';
  return el.form ? 'choice' : null;
}

// Only real user input counts (isTrusted), and the field is taken from the
// event's composed path so an input inside an open shadow root is still the
// input itself. A field inside a closed shadow root cannot be looked at, so
// it is not tracked.
function noteEdit(e) {
  if (!e.isTrusted) return;
  var path = e.composedPath ? e.composedPath() : null;
  var el = (path && path[0]) || e.target;
  if (!el || el.nodeType !== 1) return;
  if (_edited[_edited.length - 1] === el) return;
  if (!fieldKind(el)) return;
  var i = _edited.indexOf(el);
  if (i !== -1) _edited.splice(i, 1);
  _edited.push(el);
  if (_edited.length > EDITED_MAX) {
    _edited = _edited.filter(stillUnsaved);
    if (_edited.length > EDITED_MAX) _edited.splice(0, _edited.length - EDITED_MAX);
  }
}

// A submitted or reset form is done with: its fields stop counting.
function forgetForm(e) {
  var form = e.target;
  if (!form || form.nodeType !== 1) return;
  _edited = _edited.filter(function(x) {
    return x.form !== form && !form.contains(x);
  });
}

addEventListener('input', noteEdit, { capture: true, passive: true });
addEventListener('change', noteEdit, { capture: true, passive: true });
addEventListener('submit', forgetForm, { capture: true, passive: true });
addEventListener('reset', forgetForm, { capture: true, passive: true });

function hasText(el) {
  return /[^\s​-‍﻿]/.test(el.textContent || '');
}

function selectChanged(el) {
  for (var i = 0; i < el.options.length; i++) {
    if (el.options[i].selected !== el.options[i].defaultSelected) return true;
  }
  return false;
}

// Whether a field still holds something the page would not bring back on a
// reload. An editor counts while it has any text in it: after a message is
// sent it is emptied or removed, and either one lets the tab go.
function stillUnsaved(el) {
  if (!el.isConnected) return false;
  if (el.isContentEditable) return hasText(el);
  if (el.tagName === 'TEXTAREA') return el.value !== el.defaultValue;
  if (el.tagName === 'SELECT') return selectChanged(el);
  if (el.tagName === 'INPUT') {
    var type = el.type;
    if (type === 'checkbox' || type === 'radio') return el.checked !== el.defaultChecked;
    if (type === 'file') return !!(el.files && el.files.length);
    return el.value !== el.defaultValue;
  }
  return false;
}

// Compares fields with the page's own defaults, for edits this copy did not
// see happen. Rich-text editors cannot be judged this way (there is nothing to
// compare them with) and are left out.
//   - A copy that arrived after the page was in use checks every kind of field,
//     which is why the setting covers rich-text editors only in pages opened, or
//     reloaded, after it was turned on.
//   - In a page brought back from history only typed text matters: Chrome
//     refills text fields and textareas. Fields a person cannot type into
//     (disabled, read-only, not shown) are skipped, since a page fills those
//     itself, and so are checkboxes and menus a page sets from its own state.
function scanFields(textOnly) {
  var fields = document.querySelectorAll(textOnly ? 'input, textarea' : 'input, textarea, select');
  for (var i = 0; i < fields.length; i++) {
    var el = fields[i];
    if (el.disabled) continue;
    var kind = fieldKind(el);
    if (!kind) continue;
    if (textOnly) {
      if (kind !== 'text' || el.readOnly || !el.getClientRects().length) continue;
    }
    if (stillUnsaved(el)) return true;
  }
  return false;
}

function hasUnsavedFormData() {
  for (var i = _edited.length - 1; i >= 0; i--) {
    if (stillUnsaved(_edited[i])) return true;
  }
  if (!_seenFromStart) return scanFields(false);
  return _historyLoad && scanFields(true);
}

} // end double-injection guard
