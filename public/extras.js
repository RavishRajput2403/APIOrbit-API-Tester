/* APIOrbit extras: Vercel Analytics hook and the API warm-up.
   Nothing here changes how requests are sent. */
(function () {
  'use strict';

  /* Remember logins on this computer.
     The pages keep the token, the team password, each Sequence API's own token and the Request form
     in sessionStorage (this tab only). When "Remember on this computer" is on (the default), a copy is
     also kept in localStorage and put back when you open a new tab, so you don't type them again.
     Turning it off deletes those copies. */
  var KEEP = ['bat.token', 'bat.pw', 'apiorbit.sequence.tokens', 'apiorbit.simple.form'];
  var KEEP_PREFIX = 'apiorbit.keep.';
  function rememberOn() {
    try { return localStorage.getItem('apiorbit.remember') !== '0'; } catch (e) { return false; }
  }
  window.apiorbitRemember = rememberOn;
  try {
    var proto = Storage.prototype;
    var origSet = proto.setItem;
    var origRemove = proto.removeItem;
    if (rememberOn()) {
      KEEP.forEach(function (k) {
        var v = localStorage.getItem(KEEP_PREFIX + k);
        if (v !== null && sessionStorage.getItem(k) === null) origSet.call(sessionStorage, k, v);
      });
    }
    proto.setItem = function (k, v) {
      origSet.call(this, k, v);
      if (this === window.sessionStorage && KEEP.indexOf(k) >= 0 && rememberOn()) {
        try { origSet.call(localStorage, KEEP_PREFIX + k, String(v)); } catch (e) { /* storage full */ }
      }
    };
    proto.removeItem = function (k) {
      origRemove.call(this, k);
      if (this === window.sessionStorage && KEEP.indexOf(k) >= 0) origRemove.call(localStorage, KEEP_PREFIX + k);
    };
    document.addEventListener('DOMContentLoaded', function () {
      var boxes = document.querySelectorAll('input[data-remember]');
      Array.prototype.forEach.call(boxes, function (box) {
        box.checked = rememberOn();
        box.addEventListener('change', function () {
          origSet.call(localStorage, 'apiorbit.remember', box.checked ? '1' : '0');
          KEEP.forEach(function (k) {
            if (box.checked) {
              var v = sessionStorage.getItem(k);
              if (v !== null) origSet.call(localStorage, KEEP_PREFIX + k, v);
            } else origRemove.call(localStorage, KEEP_PREFIX + k);
          });
          if (!box.checked) {
            // Also take the tokens out of the saved Sequence (its APIs, payloads and data stay).
            try {
              var cfg = JSON.parse(localStorage.getItem('apiorbit.config.v2') || 'null');
              if (cfg) { cfg.token = ''; origSet.call(localStorage, 'apiorbit.config.v2', JSON.stringify(cfg)); }
            } catch (e) { /* ignore */ }
            try {
              var seq = JSON.parse(localStorage.getItem('apiorbit.sequence.v1') || 'null');
              if (seq && Array.isArray(seq.steps)) {
                seq.sharedToken = '';
                seq.steps.forEach(function (st) { if (st) delete st.token; });
                origSet.call(localStorage, 'apiorbit.sequence.v1', JSON.stringify(seq));
              }
            } catch (e) { /* ignore */ }
          }
        });
      });
    });
  } catch (e) { /* storage blocked: logins stay in this tab only */ }

  /* Start where you left off: opening the app's main address in a new tab (or after restarting the
     browser) goes straight to the page you used last: Request, Runner or Sequence. Clicking a tab
     inside the app always goes where you clicked. */
  try {
    var here = /runner\.html$/.test(location.pathname) ? 'runner.html'
      : /sequence\.html$/.test(location.pathname) ? 'sequence.html'
      : /(^\/$|\/index\.html$)/.test(location.pathname) ? '' : null;
    var firstPageInTab = !sessionStorage.getItem('apiorbit.tabStarted');
    sessionStorage.setItem('apiorbit.tabStarted', '1');
    var rememberPage = function () { if (here !== null) localStorage.setItem('apiorbit.lastPage', here); };
    var last = localStorage.getItem('apiorbit.lastPage');
    if (here === '' && firstPageInTab && last && !document.prerendering && !location.search && !location.hash) {
      document.documentElement.style.visibility = 'hidden'; // no flash of the Request page
      location.replace(last);
    } else if (document.prerendering) {
      document.addEventListener('prerenderingchange', rememberPage, { once: true }); // only count it once you actually open it
    } else rememberPage();
  } catch (e) { /* storage blocked: always start on the page you opened */ }

  /* 0) No blink when you switch pages.
     This file loads in <head> before anything is drawn, so the saved light/dark theme is set
     here, before the first paint. (The page scripts load later and would flash the light theme.) */
  try {
    var savedTheme = localStorage.getItem('apiorbit.theme');
    if (!savedTheme && window.matchMedia && matchMedia('(prefers-color-scheme: dark)').matches) savedTheme = 'dark';
    if (savedTheme === 'dark' || savedTheme === 'light') document.documentElement.dataset.theme = savedTheme;
  } catch (e) { /* storage blocked: keep the default */ }

  /* Light/dark switch: the new theme spreads out in a circle from the moon button.
     Handled here for all three pages, before the page's own click handler (which is skipped).
     Browsers without View Transitions, or with reduced motion turned on, just switch instantly. */
  document.addEventListener('click', function (e) {
    var btn = e.target && e.target.closest && e.target.closest('#btnTheme');
    if (!btn) return;
    e.stopPropagation();
    e.preventDefault();
    var root = document.documentElement;
    var next = root.dataset.theme === 'dark' ? 'light' : 'dark';
    var apply = function () {
      root.dataset.theme = next;
      try { localStorage.setItem('apiorbit.theme', next); } catch (err) { /* ignore */ }
    };
    var reduce = window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (!document.startViewTransition || reduce) return apply();

    var r = btn.getBoundingClientRect();
    var x = r.left + r.width / 2;
    var y = r.top + r.height / 2;
    var radius = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y)); // reach the farthest corner
    root.classList.add('theme-switching');
    var t;
    try { t = document.startViewTransition(apply); } catch (err) { root.classList.remove('theme-switching'); return apply(); }
    t.ready.then(function () {
      root.animate(
        { clipPath: ['circle(0px at ' + x + 'px ' + y + 'px)', 'circle(' + radius + 'px at ' + x + 'px ' + y + 'px)'] },
        { duration: 600, easing: 'cubic-bezier(0.4, 0, 0.2, 1)', pseudoElement: '::view-transition-new(root)' }
      );
    }).catch(function () { /* skipped: the theme is already applied */ });
    t.finished.finally(function () { root.classList.remove('theme-switching'); });
  }, true);

  /* Two independent columns on big screens.
     Scrolling with the mouse over the right-hand panel (results / response) scrolls only that
     panel, never the page, so the left column and the background stay where they are.
     Scrolling anywhere else moves the left column; the right panel is sticky. */
  var PANEL = '.page.simple > .card:nth-child(2), .page:not(.simple) > .card:nth-child(3)';
  function canScroll(el, dy) {
    var oy = getComputedStyle(el).overflowY;
    if (oy !== 'auto' && oy !== 'scroll') return false;
    return dy > 0 ? el.scrollTop + el.clientHeight < el.scrollHeight - 1 : el.scrollTop > 0;
  }
  document.addEventListener('wheel', function (e) {
    if (window.innerWidth < 1200 || e.ctrlKey || Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
    var panel = e.target && e.target.closest && e.target.closest(PANEL);
    if (!panel) return;
    for (var el = e.target; el && el !== panel.parentNode; el = el.parentNode) {
      if (el.nodeType === 1 && canScroll(el, e.deltaY)) return; // something inside the panel scrolls: let it
    }
    e.preventDefault(); // the panel is at its end (or has nothing to scroll): don't move the page
  }, { passive: false });

  /* Fast page switching.
     Chrome and Edge load the next page in the background when you hover a tab (rules in
     /speculation-rules.json, sent by Vercel). Other browsers fetch the page early instead.
     A page loaded in the background picks up the current theme and token when it is shown. */
  var canSpeculate = window.HTMLScriptElement && HTMLScriptElement.supports && HTMLScriptElement.supports('speculationrules');
  var prefetched = {};
  function prefetchFrom(e) {
    if (canSpeculate) return;
    var a = e.target && e.target.closest && e.target.closest('.mode-nav a[href]');
    if (!a || a.getAttribute('aria-current') || prefetched[a.href]) return;
    prefetched[a.href] = true;
    var link = document.createElement('link');
    link.rel = 'prefetch';
    link.href = a.href;
    document.head.appendChild(link);
  }
  document.addEventListener('pointerover', prefetchFrom, { passive: true });
  document.addEventListener('touchstart', prefetchFrom, { passive: true });
  document.addEventListener('focusin', prefetchFrom);

  document.addEventListener('prerenderingchange', function () {
    try {
      var t = localStorage.getItem('apiorbit.theme');
      if (t === 'dark' || t === 'light') document.documentElement.dataset.theme = t;
      // The token may have been typed on the previous page after this one was loaded.
      var tokenBox = document.getElementById('token');
      var token = sessionStorage.getItem('bat.token');
      if (tokenBox && token !== null && tokenBox.value !== token) {
        tokenBox.value = token;
        tokenBox.dispatchEvent(new Event('input', { bubbles: true }));
      }
    } catch (e) { /* ignore */ }
    warm();
  });

  // The server chip in the header shows the last known state straight away instead of "Checking…".
  document.addEventListener('DOMContentLoaded', function () {
    var chip = document.getElementById('serverChip');
    if (!chip) return;
    try {
      var last = JSON.parse(sessionStorage.getItem('apiorbit.chip') || 'null');
      if (last && chip.textContent.trim() === 'Checking…') { chip.textContent = last.text; chip.className = last.cls; }
      new MutationObserver(function () {
        if (chip.textContent.trim() === 'Checking…') return;
        try { sessionStorage.setItem('apiorbit.chip', JSON.stringify({ text: chip.textContent, cls: chip.className })); } catch (e) { /* ignore */ }
      }).observe(chip, { childList: true, characterData: true, subtree: true, attributes: true, attributeFilter: ['class'] });
    } catch (e) { /* ignore */ }
  });

  /* 1) Vercel Analytics.
     This is the plain-HTML version of the <Analytics /> component. It must run BEFORE
     /_vercel/insights/script.js (index.html loads them in that order). The Content
     Security Policy forbids inline scripts, which is why this lives in a file. */
  window.va = window.va || function () { (window.vaq = window.vaq || []).push(arguments); };
  // Load the Vercel script only on the real website (it does not exist on your own computer).
  if (!/^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname)) {
    var insights = document.createElement('script');
    insights.defer = true;
    insights.src = '/_vercel/insights/script.js';
    document.head.appendChild(insights);
  }

  /* 2) Warm-up: fewer cold starts.
     Vercel starts a server function on demand, which can add 1 to 2 seconds to the first
     request. Pinging it as the page opens wakes it early, so it is already awake when you
     click Send. The ping is a GET that the server answers instantly (200 OK) and ignores.
     It is repeated if the tab was idle for a while. Skipped when you run on your own computer. */
  var isLocal = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname);
  function warm() {
    var now = Date.now();
    var lastWarm = 0;
    try { lastWarm = Number(sessionStorage.getItem('apiorbit.warm')) || 0; } catch (e) { /* ignore */ }
    if (isLocal || document.prerendering || now - lastWarm < 4 * 60 * 1000) return; // once per tab every few minutes, not on every page
    try { sessionStorage.setItem('apiorbit.warm', String(now)); } catch (e) { /* ignore */ }
    try { fetch('/api/proxy', { method: 'GET', cache: 'no-store' }).catch(function () {}); } catch (e) { /* ignore */ }
  }
  warm();
  document.addEventListener('visibilitychange', function () { if (!document.hidden) warm(); });
  document.addEventListener('focusin', warm, { passive: true }); // also when someone starts working
})();