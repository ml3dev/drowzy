// Honour the theme chosen with the popup's toggle (see changelog.js).
try {
  chrome.storage.local.get('theme', function(res) {
    var t = res && res.theme;
    if (t === 'light' || t === 'dark') document.documentElement.setAttribute('data-theme', t);
  });
} catch (e) {}

try {
  var uiLang = chrome.i18n.getUILanguage();
  document.documentElement.lang = uiLang;
  // same right-to-left rule as the What's New page; without it Arabic, Hebrew
  // and Persian read left to right here, with full stops at the line starts
  document.documentElement.dir = ['ar', 'he', 'iw', 'fa', 'ur'].indexOf((uiLang || '').toLowerCase().split('-')[0]) !== -1 ? 'rtl' : 'ltr';
  document.querySelectorAll('[data-i18n]').forEach(function(el) {
    var msg = chrome.i18n.getMessage(el.getAttribute('data-i18n'));
    if (msg) el.textContent = msg;
  });
  var title = chrome.i18n.getMessage('privacyTitle');
  if (title) document.getElementById('pageTitle').textContent = title;
} catch(e) {}
