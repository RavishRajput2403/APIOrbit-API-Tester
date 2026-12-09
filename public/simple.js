'use strict';
/*
 * APIOrbit: the home page (one request at a time). Plain JavaScript, no build step.
 * It talks to the same /api/proxy as the Runner, so CORS never gets in the way.
 *
 * Where to look when you want to change something:
 *   What is sent ................ buildSpec
 *   Passed / Failed verdict ..... findFailures, verdict
 *   Response layout ............. renderResult
 *   History ..................... addHistory, renderHistory
 *   What "New" clears ........... newRequest
 */
(function () {
  /* ---------------------------------------------------------------- helpers */
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const escapeHtml = (s) =>
    String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmtMs = (ms) => (ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${Math.round(ms)} ms`);
  const fmtBytes = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`);
  const checkedValue = (name) => $(`input[name="${name}"]:checked`).value;
  const TOKEN_REF = '$' + '{API_TOKEN}'; // shell variable used in copied cURL commands
  const NO_BODY = ['GET', 'DELETE'];

  const safeStore = (kind) => ({
    get(k) { try { return window[kind].getItem(k); } catch { return null; } },
    set(k, v) { try { window[kind].setItem(k, v); } catch { /* storage blocked: ignore */ } },
    remove(k) { try { window[kind].removeItem(k); } catch { /* ignore */ } },
  });
  const local = safeStore('localStorage');
  const session = safeStore('sessionStorage');

  const FORM_KEY = 'apiorbit.simple.form'; // kept for this browser tab only, like the token
  const HIST_KEY = 'apiorbit.simple.history'; // kept on this computer; secrets are masked
  const SENSITIVE = /key|token|secret|pass|auth|sig|credential/i;

  const state = {
    server: { passwordRequired: false, teamTokenAvailable: false, allowedHosts: [] },
    serverLoaded: false,
    password: session.get('bat.pw') || '',
    controller: null,
    sending: false,
    last: null, // { spec, data, verdict }
    vtab: 'body',
    view: 'pretty',
  };

  /* ---------------------------------------------------- key / value editors */
  function kvEditor(root, onChange) {
    const addRow = (key = '', value = '', on = true) => {
      const row = document.createElement('div');
      row.className = 'kv-row';
      row.innerHTML =
        '<input type="checkbox" class="kv-on" aria-label="Use this row">' +
        '<input type="text" class="kv-k mono" placeholder="Name" aria-label="Name" autocomplete="off" spellcheck="false">' +
        '<input type="text" class="kv-v mono" placeholder="Value" aria-label="Value" autocomplete="off" spellcheck="false">' +
        '<button type="button" class="icon-btn kv-x" aria-label="Remove row" title="Remove"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg></button>';
      $('.kv-k', row).value = key;
      $('.kv-v', row).value = value;
      $('.kv-on', row).checked = on;
      root.appendChild(row);
    };
    const rows = () => Array.from(root.children);
    const isBlank = (row) => !$('.kv-k', row).value && !$('.kv-v', row).value;
    const keepOneBlank = () => {
      const all = rows();
      if (!all.length || !isBlank(all[all.length - 1])) addRow();
      rows().forEach((r, i, a) => r.classList.toggle('is-blank', i === a.length - 1 && isBlank(r)));
    };
    root.addEventListener('input', (e) => { if (e.target.matches('.kv-k, .kv-v')) { keepOneBlank(); onChange(); } });
    root.addEventListener('change', onChange);
    root.addEventListener('click', (e) => {
      const x = e.target.closest('.kv-x');
      if (!x) return;
      x.closest('.kv-row').remove();
      keepOneBlank();
      onChange();
    });
    const all = () => rows().map((r) => ({ key: $('.kv-k', r).value, value: $('.kv-v', r).value, on: $('.kv-on', r).checked })).filter((p) => p.key || p.value);
    keepOneBlank();
    return {
      all,
      active: () => all().filter((p) => p.on && p.key.trim()),
      set(pairs) { root.innerHTML = ''; (pairs || []).forEach((p) => addRow(p.key, p.value, p.on !== false)); keepOneBlank(); },
    };
  }

  const params = kvEditor($('#kvParams'), onFormChange);
  const headers = kvEditor($('#kvHeaders'), onFormChange);

  /* -------------------------------------------------------------- the form */
  function readForm() {
    return {
      method: $('#method').value,
      url: $('#url').value,
      params: params.all(),
      headers: headers.all(),
      auth: { mode: checkedValue('auth'), keyParam: $('#keyParam').value, useTeamToken: $('#useTeamToken').checked },
      body: $('#body').value,
      timeout: $('#timeout').value,
      checkBody: $('#checkBody').checked,
    };
  }

  function writeForm(f) {
    $('#method').value = f.method || 'POST';
    $('#url').value = f.url || '';
    params.set(f.params);
    headers.set(f.headers);
    const mode = (f.auth && f.auth.mode) || 'bearer';
    const radio = $(`input[name="auth"][value="${mode}"]`);
    if (radio) radio.checked = true;
    $('#keyParam').value = (f.auth && f.auth.keyParam) || 'api_key';
    $('#useTeamToken').checked = !!(f.auth && f.auth.useTeamToken);
    $('#body').value = f.body || '';
    $('#timeout').value = f.timeout || 15;
    $('#checkBody').checked = f.checkBody !== false;
  }

  function onFormChange() {
    session.set(FORM_KEY, JSON.stringify(readForm()));
    updateUi();
  }

  function updateUi() {
    const f = readForm();
    const mode = f.auth.mode;
    $('#keyParamField').hidden = mode !== 'query';
    const team = $('#useTeamToken').checked && state.server.teamTokenAvailable;
    $('#tokenField').hidden = mode === 'none' || team;
    $('#tokenLabel').textContent = mode === 'query' ? 'API key' : 'Bearer token';
    $('#teamTokenRow').hidden = !state.server.teamTokenAvailable || mode === 'none';

    const bodyAllowed = !NO_BODY.includes(f.method);
    $('#body').disabled = !bodyAllowed;
    $('#btnBeautify').disabled = !bodyAllowed;
    $('#bodyNote').textContent = bodyAllowed ? '' : `${f.method} requests have no body. Use the Params tab to add values to the address.`;
    $('#bodyNote').className = bodyAllowed ? 'note' : 'note info';

    const count = (n) => (n ? String(n) : '');
    $('#cParams').textContent = count(params.active().length);
    $('#cHeaders').textContent = count(headers.active().length);
    $('#cBody').textContent = bodyAllowed && f.body.trim() ? '•' : '';

    $$('.panel').forEach((p) => { p.hidden = p.dataset.panel !== checkedValue('rtab'); });
  }

  /* ----------------------------------------------------------- build + send */
  function buildSpec(f) {
    const hdr = {};
    f.headers.filter((p) => p.on && p.key.trim()).forEach((p) => { hdr[p.key.trim()] = p.value; });
    const spec = {
      method: f.method,
      url: f.url.trim(),
      headers: hdr,
      auth: {
        mode: f.auth.mode,
        token: $('#token').value,
        keyParam: (f.auth.keyParam || 'api_key').trim(),
        useTeamToken: f.auth.useTeamToken && state.server.teamTokenAvailable,
      },
      timeoutMs: Math.min(Math.max(Number(f.timeout) || 15, 1), 25) * 1000,
    };
    const query = {};
    f.params.filter((p) => p.on && p.key.trim()).forEach((p) => { query[p.key.trim()] = p.value; });
    if (Object.keys(query).length) spec.query = query;
    if (!NO_BODY.includes(f.method) && f.body.trim()) {
      try { spec.body = JSON.parse(f.body); } catch (err) {
        const e = new Error(`The body is not valid JSON (${err.message}). Check commas, quotes and brackets.`);
        e.tab = 'body';
        throw e;
      }
    }
    return spec;
  }

  function showReqError(message, tab) {
    const el = $('#reqError');
    el.hidden = !message;
    el.textContent = message || '';
    if (message && tab) { $(`input[name="rtab"][value="${tab}"]`).checked = true; updateUi(); }
  }

  async function send() {
    if (state.sending) return;
    showReqError('');
    if (state.server.passwordRequired && !state.password) return openPasswordModal();

    const f = readForm();
    let spec;
    try { spec = buildSpec(f); } catch (err) { return showReqError(err.message, err.tab); }
    if (!spec.url) { $('#url').focus(); return showReqError('Add an API address first, for example https://api.example.com/v1/orders.'); }
    try { new URL(spec.url); } catch { $('#url').focus(); return showReqError('That address is not valid. Start it with https:// or http://'); }

    state.sending = true;
    state.controller = new AbortController();
    $('#btnSend').disabled = true;
    $('#btnSend').textContent = 'Sending…';
    renderSending();

    try {
      const h = { 'content-type': 'application/json' };
      if (state.password) h['x-access-password'] = state.password;
      const res = await fetch('/api/proxy', { method: 'POST', headers: h, body: JSON.stringify(spec), signal: state.controller.signal });
      let data = null;
      try { data = await res.json(); } catch { /* not JSON */ }

      if (res.status === 401) {
        state.password = '';
        session.remove('bat.pw');
        renderEmpty();
        openPasswordModal();
        return showReqError('The team password is missing or wrong.');
      }
      if (data && data.code) { renderEmpty(); return showReqError(data.error || `The server refused the request (${res.status}).`); }
      if (!res.ok || !data) { renderEmpty(); return showReqError(`The server did not answer properly (HTTP ${res.status}). Try again in a moment.`); }

      state.last = { spec, data, verdict: verdict(data, f.checkBody) };
      state.vtab = data.response ? 'body' : 'request';
      renderResult();
      addHistory(f, data);
    } catch (err) {
      renderEmpty();
      if (err.name !== 'AbortError') showReqError('Could not reach the APIOrbit server. Check your internet connection and try again.');
    } finally {
      state.sending = false;
      state.controller = null;
      $('#btnSend').disabled = false;
      $('#btnSend').textContent = 'Send';
    }
  }

  /* --------------------------------------------------------------- verdict */
  function getPathReason(item) {
    if (typeof item === 'string') return item;
    const why = item && (item.failReason || item.reason || item.message || item.error || item.errorMessage);
    const ref = item && (item.referenceNumber || item.reference || item.id || item.orderNumber);
    return [ref, why && String(why).trim()].filter(Boolean).join(': ') || JSON.stringify(item).slice(0, 120);
  }

  /** A 200 whose body says it failed (failure list, failCount, success:false, status:"error"). Returns a reason or ''. */
  function findFailures(json) {
    if (!json || typeof json !== 'object' || Array.isArray(json)) return '';
    const scopes = [json, json.data, json.response, json.result].filter((x) => x && typeof x === 'object' && !Array.isArray(x));
    for (const scope of scopes) {
      for (const [key, value] of Object.entries(scope)) {
        if (Array.isArray(value) && value.length && /^(fail(ed|ure|ures)?(list)?|errors?(list)?)$/.test(key.toLowerCase())) {
          return value.slice(0, 3).map(getPathReason).join('; ') + (value.length > 3 ? ` (and ${value.length - 3} more)` : '');
        }
      }
    }
    for (const scope of scopes) {
      for (const [key, value] of Object.entries(scope)) {
        const k = key.toLowerCase();
        if (typeof value === 'number' && value > 0 && /^(fail(ed|ure|ures)?|error)(s)?count$/.test(k)) return `${key} is ${value}.`;
        if (value === false && /^(success|ok)$/.test(k)) return `The response says ${key}: false.`;
        if (typeof value === 'string' && /^(status|result)$/.test(k) && /^(error|failed|failure|fail)$/i.test(value.trim())) return `The response says ${key}: "${value}".`;
      }
    }
    return '';
  }

  function reasonFrom(body) {
    let json;
    try { json = JSON.parse(body); } catch { return String(body || '').trim().slice(0, 200); }
    const found = findFailures(json);
    if (found) return found;
    for (const k of ['message', 'error', 'error_description', 'detail', 'failReason', 'reason', 'msg']) {
      const v = json && typeof json === 'object' ? json[k] : undefined;
      if (typeof v === 'string' && v.trim()) return v.trim().slice(0, 200);
      if (v && typeof v === 'object' && typeof v.message === 'string') return v.message.slice(0, 200);
    }
    return '';
  }

  /** Passed for 2xx without reported failures. Everything else is Failed, with a reason. */
  function verdict(data, checkBody) {
    if (data.networkError || !data.response) return { ok: false, reason: `No response came back: ${data.networkError || 'unknown error'}` };
    const { status, body } = data.response;
    if (status >= 200 && status < 300) {
      if (checkBody) {
        let json = null;
        try { json = JSON.parse(body); } catch { /* not JSON */ }
        const found = findFailures(json);
        if (found) return { ok: false, reason: `Status ${status}, but the response reports a failure: ${found}` };
      }
      return { ok: true, reason: '' };
    }
    const why = reasonFrom(body);
    const label = status >= 500 ? `Server error ${status}` : status >= 400 ? `Error ${status}` : status >= 300 ? `Redirect ${status} (APIOrbit does not follow redirects)` : `Unexpected status ${status}`;
    return { ok: false, reason: why ? `${label}: ${why}` : label };
  }

  /* ------------------------------------------------------------ rendering */
  function highlightJson(text) {
    const safe = text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    return safe.replace(
      /("(\\u[a-fA-F0-9]{4}|\\[^u]|[^\\"])*"(\s*:)?|\b(true|false|null)\b|-?\d+(?:\.\d*)?(?:[eE][+-]?\d+)?)/g,
      (m) => {
        let cls = 'num';
        if (m.startsWith('"')) cls = m.endsWith(':') ? 'key' : 'str';
        else if (m === 'true' || m === 'false') cls = 'bool';
        else if (m === 'null') cls = 'null';
        return `<span class="tok-${cls}">${m}</span>`;
      });
  }
  const prettyJson = (text) => { try { return { text: JSON.stringify(JSON.parse(text), null, 2), json: true }; } catch { return { text, json: false }; } };
  const codeBlock = (text, json) => `<pre class="code">${json ? highlightJson(text) : escapeHtml(text)}</pre>`;

  function toCurl(req) {
    const q = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
    const lines = [`curl -X ${req.method} "${req.url.replace(/\*\*\*/g, TOKEN_REF)}"`];
    Object.entries(req.headers || {}).forEach(([k, v]) => {
      if (k === 'accept' || k === 'user-agent') return;
      lines.push(k === 'authorization' ? `  -H "Authorization: ${String(v).replace('***', TOKEN_REF)}"` : `  -H ${q(`${k}: ${v}`)}`);
    });
    if (req.body !== null && req.body !== undefined) lines.push(`  -d ${q(JSON.stringify(req.body))}`);
    return lines.join(' \\\n');
  }

  const area = $('#respArea');

  function renderEmpty() {
    state.last = null;
    area.innerHTML =
      '<div class="resp-empty"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 11.5 21 3l-8.5 18-2-7.5z"/></svg>' +
      '<strong>No response yet</strong><span>Press <kbd>Send</kbd> or <kbd>Ctrl</kbd> + <kbd>Enter</kbd>.</span></div>';
  }

  function renderSending() {
    area.innerHTML =
      '<div class="resp-empty"><span class="spinner" aria-hidden="true"></span><strong>Sending…</strong>' +
      '<button class="btn quiet" type="button" data-act="cancel">Cancel</button></div>';
  }

  function statusClass(code) { return code < 300 ? 'ok' : code < 400 ? 'warn' : 'bad'; }

  function renderResult() {
    const { spec, data, verdict: v } = state.last;
    const r = data.response;
    const out = [];

    out.push('<div class="resp-bar">');
    out.push(`<span class="pill big ${v.ok ? 'pass' : 'fail'}"><i></i>${v.ok ? 'Passed' : 'Failed'}</span>`);
    if (r) out.push(`<span class="code-status ${statusClass(r.status)} mono">${r.status} ${escapeHtml(r.statusText || '')}</span>`);
    out.push(`<span class="meta">${fmtMs(data.durationMs)}</span>`);
    if (r) out.push(`<span class="meta">${fmtBytes(new Blob([r.body || '']).size)}</span>`);
    out.push('<div class="resp-actions">');
    if (r) out.push('<button class="btn quiet small" type="button" data-act="copy-body">Copy body</button><button class="btn quiet small" type="button" data-act="download">Download</button>');
    out.push('<button class="btn quiet small" type="button" data-act="curl">Copy cURL</button></div></div>');

    if (!v.ok) out.push(`<div class="callout"><strong>What went wrong</strong><br>${escapeHtml(v.reason)}</div>`);

    const tabs = r ? ['body', 'headers', 'request'] : ['request'];
    const labels = { body: 'Body', headers: 'Headers', request: 'Request' };
    if (!tabs.includes(state.vtab)) state.vtab = tabs[0];
    out.push('<fieldset class="seg seg-small tabs"><legend class="sr-only">Response sections</legend>' +
      tabs.map((t) => `<label><input type="radio" name="vtab" value="${t}"${state.vtab === t ? ' checked' : ''}><span>${labels[t]}${t === 'headers' && r ? ` <b>${Object.keys(r.headers || {}).length}</b>` : ''}</span></label>`).join('') +
      '</fieldset>');

    out.push('<div class="resp-view">');
    if (state.vtab === 'body' && r) {
      const pretty = prettyJson(r.body || '');
      const showPretty = state.view === 'pretty' && pretty.json;
      out.push('<div class="view-row"><fieldset class="seg seg-small"><legend class="sr-only">Body format</legend>' +
        `<label><input type="radio" name="rview" value="pretty"${showPretty || (state.view === 'pretty' && !pretty.json) ? ' checked' : ''}><span>Pretty</span></label>` +
        `<label><input type="radio" name="rview" value="raw"${state.view === 'raw' ? ' checked' : ''}><span>Raw</span></label></fieldset></div>`);
      if (!(r.body || '').length) out.push('<p class="muted">The response body is empty.</p>');
      else out.push(codeBlock(showPretty ? pretty.text : r.body, showPretty));
      if (r.truncated) out.push('<p class="hint">The body was long, so only the first part is shown.</p>');
    } else if (state.vtab === 'headers' && r) {
      const rows = Object.entries(r.headers || {}).map(([k, val]) => `<tr><td class="mono">${escapeHtml(k)}</td><td class="mono">${escapeHtml(val)}</td></tr>`).join('');
      out.push(rows ? `<div class="table-wrap"><table class="hdr-table"><tbody>${rows}</tbody></table></div>` : '<p class="muted">No headers.</p>');
    } else {
      const q = data.request;
      out.push(`<p class="reqline"><span class="method">${escapeHtml(q.method)}</span><code>${escapeHtml(q.url)}</code></p>`);
      if (q.body !== null && q.body !== undefined) out.push('<h4>Body</h4>' + codeBlock(JSON.stringify(q.body, null, 2), true));
      out.push('<h4>Headers</h4>' + codeBlock(JSON.stringify(q.headers, null, 2), true));
    }
    out.push('</div>');
    area.innerHTML = out.join('');
  }

  /* ------------------------------------------------------------- history */
  function readHistory() {
    try { return JSON.parse(local.get(HIST_KEY) || '[]'); } catch { return []; }
  }

  /** Query values with names like api_key or token are replaced by *** before anything is stored. */
  function maskUrl(url) {
    try {
      const u = new URL(url);
      u.searchParams.forEach((v, k) => { if (SENSITIVE.test(k) && v) u.searchParams.set(k, '***'); });
      return decodeURI(u.toString()).replace(/%2A%2A%2A/g, '***');
    } catch { return url; }
  }

  function addHistory(f, data) {
    const entry = {
      at: Date.now(),
      method: f.method,
      url: maskUrl(f.url.trim()),
      params: f.params.map((p) => (SENSITIVE.test(p.key) ? { ...p, value: '' } : p)),
      headers: f.headers.filter((h) => !SENSITIVE.test(h.key)),
      auth: { mode: f.auth.mode, keyParam: f.auth.keyParam },
      body: f.body,
      timeout: f.timeout,
      checkBody: f.checkBody,
      status: data.response ? data.response.status : 0,
      ms: Math.round(data.durationMs),
    };
    const list = readHistory().filter((h) => !(h.method === entry.method && h.url === entry.url && h.body === entry.body));
    list.unshift(entry);
    local.set(HIST_KEY, JSON.stringify(list.slice(0, 15)));
    renderHistory();
  }

  function renderHistory() {
    const list = readHistory();
    $('#histList').innerHTML = list.length
      ? list.map((h, i) => {
          const cls = !h.status ? 'bad' : h.status < 300 ? 'ok' : h.status < 400 ? 'warn' : 'bad';
          return `<button type="button" class="hist-item" data-i="${i}"><span class="method m-${h.method.toLowerCase()}">${h.method}</span>` +
            `<span class="hist-url mono">${escapeHtml(h.url)}</span><span class="code-status ${cls} mono">${h.status || 'err'}</span></button>`;
        }).join('')
      : '<p class="muted hist-empty">Nothing yet. Requests you send show up here.</p>';
    $('#histClear').hidden = !list.length;
  }

  /* ----------------------------------------------------------- small bits */
  function toast(message, kind = '') {
    const el = document.createElement('div');
    el.className = `toast ${kind}`.trim();
    el.textContent = message;
    $('#toasts').appendChild(el);
    setTimeout(() => el.remove(), kind === 'error' ? 9000 : 4500);
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      toast('Copied.');
    } catch {
      const t = document.createElement('textarea');
      t.value = text;
      document.body.appendChild(t);
      t.select();
      try { document.execCommand('copy'); toast('Copied.'); } catch { toast('Could not copy. Select the text and copy it by hand.', 'error'); }
      t.remove();
    }
  }

  function openPasswordModal() {
    $('#pwModal').hidden = false;
    $('#pwInput').value = '';
    $('#pwInput').focus();
  }

  function applyTheme(theme) {
    document.documentElement.dataset.theme = theme;
    local.set('apiorbit.theme', theme);
  }

  function renderServerChip() {
    const chip = $('#serverChip');
    const { allowedHosts, passwordRequired } = state.server;
    chip.classList.remove('ok', 'warn');
    if (!state.serverLoaded) { chip.textContent = 'Server not reachable'; chip.classList.add('warn'); }
    else if (!allowedHosts.length) { chip.textContent = 'Can call any API'; chip.title = 'No setup needed. Paste any API address.'; chip.classList.add('ok'); }
    else {
      chip.textContent = allowedHosts.length === 1 ? `Calls ${allowedHosts[0]}` : `Calls ${allowedHosts.length} approved hosts`;
      chip.title = 'Allowed: ' + allowedHosts.join(', ');
      chip.classList.add('ok');
    }
    $('#btnLock').hidden = !passwordRequired;
  }

  async function loadServerConfig() {
    try {
      state.server = await (await fetch('/api/config')).json();
      state.serverLoaded = true;
    } catch { state.serverLoaded = false; }
    renderServerChip();
    updateUi();
    if (state.server.passwordRequired && !state.password) openPasswordModal();
  }

  /** Empty every box and the response so the page is ready for a different API. Theme and team password are kept. */
  function newRequest() {
    if (state.sending) return toast('Wait for the request to finish, or cancel it first.', 'warn');
    const f = readForm();
    if (f.url.trim() || f.body.trim() || f.params.length || f.headers.length || state.last) {
      let ok = true;
      try { ok = window.confirm('Start a new request? This clears the address, login, params, headers, body and response.'); } catch { /* no dialogs: go ahead */ }
      if (!ok) return;
    }
    writeForm({ method: 'POST', url: '', params: [], headers: [], auth: { mode: 'bearer', keyParam: 'api_key' }, body: '', timeout: 15, checkBody: true });
    const keepLogin = window.apiorbitRemember && window.apiorbitRemember(); // remembered logins survive New
    if (!keepLogin) $('#token').value = '';
    $('#token').type = 'password';
    $('#tokenToggle').textContent = 'Show';
    $('#tokenToggle').setAttribute('aria-pressed', 'false');
    if (!keepLogin) session.remove('bat.token');
    $('input[name="rtab"][value="auth"]').checked = true;
    showReqError('');
    renderEmpty();
    onFormChange();
    window.scrollTo({ top: 0, behavior: 'smooth' });
    $('#url').focus();
    toast('Ready for a new request.');
  }

  /* ------------------------------------------------------------------ init */
  function init() {
    applyTheme(local.get('apiorbit.theme') || (window.matchMedia && matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'));

    let saved = null;
    try { saved = JSON.parse(session.get(FORM_KEY) || 'null'); } catch { /* ignore */ }
    writeForm(saved || { method: 'POST', params: [], headers: [], auth: { mode: 'bearer', keyParam: 'api_key' }, timeout: 15, checkBody: true });
    $('#token').value = session.get('bat.token') || '';

    $('#app').addEventListener('input', (e) => { if (!e.target.closest('.kv')) onFormChange(); });
    $('#app').addEventListener('change', (e) => { if (!e.target.closest('.kv')) onFormChange(); });
    $('#token').addEventListener('input', (e) => session.set('bat.token', e.target.value));
    $('#tokenToggle').addEventListener('click', (e) => {
      const show = $('#token').type === 'password';
      $('#token').type = show ? 'text' : 'password';
      e.currentTarget.textContent = show ? 'Hide' : 'Show';
      e.currentTarget.setAttribute('aria-pressed', String(show));
    });
    $('#btnBeautify').addEventListener('click', () => {
      try { $('#body').value = JSON.stringify(JSON.parse($('#body').value), null, 2); onFormChange(); }
      catch { showReqError('That is not valid JSON, so it cannot be tidied up. Check commas, quotes and brackets.', 'body'); }
    });

    $('#btnSend').addEventListener('click', send);
    $('#url').addEventListener('keydown', (e) => { if (e.key === 'Enter') send(); });
    $('#btnNew').addEventListener('click', newRequest);
    $('#btnTheme').addEventListener('click', () => applyTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'));
    $('#btnLock').addEventListener('click', openPasswordModal);
    $('#pwForm').addEventListener('submit', (e) => {
      e.preventDefault();
      state.password = $('#pwInput').value;
      session.set('bat.pw', state.password);
      $('#pwModal').hidden = true;
      toast('Password saved for this tab.');
    });
    $('#pwCancel').addEventListener('click', () => { $('#pwModal').hidden = true; });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { $('#pwModal').hidden = true; $('#history').open = false; }
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) send();
    });

    // Response area: tabs, copy, download, cancel
    area.addEventListener('change', (e) => {
      if (e.target.name === 'vtab') { state.vtab = e.target.value; renderResult(); }
      if (e.target.name === 'rview') { state.view = e.target.value; renderResult(); }
    });
    area.addEventListener('click', (e) => {
      const b = e.target.closest('[data-act]');
      if (!b) return;
      const act = b.dataset.act;
      if (act === 'cancel') state.controller && state.controller.abort();
      if (!state.last) return;
      const { data } = state.last;
      if (act === 'copy-body') copyText(prettyJson(data.response.body || '').text);
      if (act === 'curl') copyText(toCurl(data.request));
      if (act === 'download') {
        const p = prettyJson(data.response.body || '');
        const a = document.createElement('a');
        a.href = URL.createObjectURL(new Blob([p.text], { type: 'text/plain;charset=utf-8' }));
        a.download = p.json ? 'response.json' : 'response.txt';
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 1000);
      }
    });

    // History
    $('#histList').addEventListener('click', (e) => {
      const item = e.target.closest('.hist-item');
      if (!item) return;
      const h = readHistory()[Number(item.dataset.i)];
      if (!h) return;
      writeForm(h);
      const hasBody = !NO_BODY.includes(h.method) && !!(h.body || '').trim();
      $(`input[name="rtab"][value="${hasBody ? 'body' : 'auth'}"]`).checked = true;
      $('#history').open = false;
      onFormChange();
      toast(/\*\*\*/.test(h.url) ? 'Restored. Secrets are not saved, so enter your token or key again.' : 'Restored.');
    });
    $('#histClear').addEventListener('click', () => { local.remove(HIST_KEY); renderHistory(); });
    document.addEventListener('click', (e) => { if (!e.target.closest('#history')) $('#history').open = false; });

    renderHistory();
    renderEmpty();
    updateUi();
    loadServerConfig();
  }

  init();
})();