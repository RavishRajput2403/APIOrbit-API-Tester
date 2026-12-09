'use strict';
/*
 * APIOrbit: front-end logic. Plain JavaScript, no build step.
 *
 * How it works: the browser runs the whole job and makes ONE call to /api/proxy per
 * CSV row, so every server call stays short.
 *
 * Where to look when you want to change something:
 *   PAYLOAD / {{column}} filling ... fillText, fillValue, buildSpec, planProblem, updatePayloadUI
 *   Pass/fail rules ................. evaluate
 *   Retries ......................... runRow
 *   Delay between requests .......... updateDelayUI, and the delay lines in startRun
 *   results.csv columns ............. exportCsv
 */

/* ------------------------------------------------------------------ helpers */
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
const escapeHtml = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const sleep = (ms, signal) =>
  new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
  });
const fmtMs = (ms) => (ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${Math.round(ms)} ms`);
const checkedValue = (name) => $(`input[name="${name}"]:checked`).value;
const TOKEN_REF = '$' + '{API_TOKEN}'; // shell variable used in copied cURL commands

const safeStore = (kind) => ({
  get(k) { try { return window[kind].getItem(k); } catch { return null; } },
  set(k, v) { try { window[kind].setItem(k, v); return true; } catch { return false; } },
  remove(k) { try { window[kind].removeItem(k); } catch { /* ignore */ } },
});
const local = safeStore('localStorage');
const session = safeStore('sessionStorage');

/* -------------------------------------------------------------------- state */
const MAX_TABLE_ROWS = 1000; // rows drawn in the table at once (the tape always shows every row)
const NO_BODY_METHODS = ['GET', 'DELETE'];

const state = {
  columns: [],
  records: [],
  results: new Map(), // row number (1-based) -> result
  runTargets: [],
  running: false,
  controller: null,
  fatal: null,
  startedAt: 0,
  endedAt: 0,
  filter: 'all',
  selectedRow: null,
  server: { passwordRequired: false, teamTokenAvailable: false, allowedHosts: [] },
  serverLoaded: false,
  password: session.get('bat.pw') || '',
  payloadTouched: false, // true once the user edits the payload box themselves
  lastField: 'payload', // which box the column chips insert into
};

/* ------------------------------------------------- {{column}} placeholders */
const PLACEHOLDER = /\{\{\s*([^{}]+?)\s*\}\}/g;
const HAS_PLACEHOLDER = /\{\{\s*[^{}]+?\s*\}\}/;
const EXACT_PLACEHOLDER = /^\{\{\s*([^{}]+?)\s*\}\}$/;
const has = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

const placeholderNames = (text) => Array.from(String(text).matchAll(PLACEHOLDER), (m) => m[1]);

/** Replace {{column}} inside a string with this row's value. Unknown names are left as they are. */
function fillText(text, record, encode) {
  return String(text).replace(PLACEHOLDER, (whole, name) =>
    has(record, name) ? (encode ? encodeURIComponent(record[name]) : record[name]) : whole);
}

/** Walk the parsed JSON payload and fill every string. A value that is exactly "{{col}}" can become a number or boolean. */
function fillValue(node, record, typed) {
  if (typeof node === 'string') {
    const exact = node.match(EXACT_PLACEHOLDER);
    if (exact && has(record, exact[1])) return typed ? coerce(record[exact[1]]) : record[exact[1]];
    return fillText(node, record, false);
  }
  if (Array.isArray(node)) return node.map((n) => fillValue(n, record, typed));
  if (node && typeof node === 'object') {
    return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, fillValue(v, record, typed)]));
  }
  return node;
}

function coerce(v) {
  if (v === 'true') return true;
  if (v === 'false') return false;
  if (v === 'null') return null;
  if (v !== '' && Number.isFinite(Number(v)) && String(Number(v)) === v) return Number(v);
  return v;
}

function looksLikeJson(text) {
  const t = String(text || '').trim();
  if (!/^[{[]/.test(t)) return false;
  try { JSON.parse(t); return true; } catch { return false; }
}

/** The starting payload: one field per CSV column. */
function autoTemplate(columns, records) {
  // A CSV with one column whose cells are JSON objects: send each cell as the whole body.
  if (columns.length === 1 && records && records[0] && looksLikeJson(records[0][columns[0]])) return `{{${columns[0]}}}`;
  return JSON.stringify(Object.fromEntries(columns.map((c) => [c, `{{${c}}}`])), null, 2);
}

/* ---------------------------------------------------------------------- CSV */
function parseCSV(text) {
  text = text.replace(/^﻿/, '');
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else quoted = false;
      } else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); field = ''; rows.push(row); row = [];
    } else field += c;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }

  const filled = rows.filter((r) => r.some((cell) => cell.trim() !== ''));
  if (!filled.length) return { columns: [], records: [] };
  const columns = filled[0].map((h) => h.trim());
  const records = filled.slice(1).map((r) =>
    Object.fromEntries(columns.map((h, i) => [h, (r[i] ?? '').trim()])));
  return { columns, records };
}

function csvCell(value) {
  let s = value === null || value === undefined ? '' : String(value);
  // Stop spreadsheets from running text that starts like a formula.
  if (typeof value === 'string' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/* ------------------------------------------------------------ configuration */
function numberField(id, fallback, min, max) {
  const v = Number($(id).value);
  return Number.isFinite(v) && $(id).value !== '' ? Math.min(max, Math.max(min, v)) : fallback;
}

function readConfig() {
  let extraHeaders = {};
  const rawHeaders = $('#extraHeaders').value.trim();
  if (rawHeaders) {
    try {
      extraHeaders = JSON.parse(rawHeaders);
      if (typeof extraHeaders !== 'object' || Array.isArray(extraHeaders)) throw new Error();
    } catch {
      throw new Error('Extra headers must be a JSON object, for example {"X-Env": "staging"}.');
    }
  }
  const expected = $('#expected').value.split(/[\s,]+/).map(Number).filter((n) => Number.isInteger(n) && n >= 100 && n < 600);

  const method = $('#method').value;
  const bodyAllowed = !NO_BODY_METHODS.includes(method);
  const templateRaw = $('#payload').value.trim();
  let template;
  let templateError = '';
  // Payload is exactly {{column}}: that column's cell IS the whole JSON body.
  const whole = bodyAllowed && templateRaw.match(EXACT_PLACEHOLDER);
  const wholeColumn = whole ? whole[1] : '';
  if (bodyAllowed && templateRaw && !wholeColumn) {
    try { template = JSON.parse(templateRaw); } catch {
      templateError = 'The payload is not valid JSON yet. Check the commas and brackets, and keep each {{column}} inside quotes, like "{{email}}".';
    }
  }
  return {
    method,
    url: $('#url').value.trim(),
    bodyAllowed,
    template,
    wholeColumn,
    templateRaw,
    templateError,
    coerce: $('#coerce').checked,
    checkBody: $('#checkBody').checked,
    auth: {
      mode: checkedValue('auth'),
      token: $('#token').value.trim(),
      keyParam: $('#keyParam').value.trim() || 'api_key',
      useTeamToken: state.server.teamTokenAvailable && $('#useTeamToken').checked,
    },
    extraHeaders,
    mode: checkedValue('mode'),
    delay: numberField('#delay', 500, 0, 60000),
    concurrency: numberField('#concurrency', 5, 1, 20),
    retries: numberField('#retries', 2, 0, 5),
    timeoutMs: numberField('#timeout', 10, 1, 25) * 1000,
    expected: expected.length ? expected : [200, 201],
    requiredField: $('#requiredField').value.trim(),
  };
}

/** Plain-English reason the current setup cannot run, or '' when it is fine. */
function planProblem(cfg) {
  if (cfg.templateError) return cfg.templateError;
  if (!state.columns.length) return '';
  const used = new Set([...placeholderNames(cfg.url), ...(cfg.bodyAllowed ? placeholderNames(cfg.templateRaw) : [])]);
  const missing = [...used].filter((n) => !state.columns.includes(n));
  if (!missing.length) return '';
  const names = missing.map((n) => `{{${n}}}`).join(', ');
  return `${names} ${missing.length === 1 ? 'does' : 'do'} not match a CSV column. Your columns are: ${state.columns.join(', ')}.`;
}

const SAVED_FIELDS = ['method', 'url', 'keyParam', 'extraHeaders', 'delay', 'concurrency', 'retries', 'timeout', 'expected', 'requiredField', 'payload'];
const SAVED_CHECKS = ['coerce', 'useTeamToken', 'checkBody'];
const SAVED_RADIOS = ['auth', 'mode'];

function saveConfig() {
  const data = { payloadTouched: state.payloadTouched };
  SAVED_FIELDS.forEach((id) => { data[id] = $('#' + id).value; });
  SAVED_CHECKS.forEach((id) => { data[id] = $('#' + id).checked; });
  SAVED_RADIOS.forEach((name) => { data[name] = checkedValue(name); });
  // Also keep the token (unless "Remember on this computer" is off) and the CSV data, so the page
  // comes back exactly as you left it after closing the tab or the browser.
  const remember = window.apiorbitRemember ? window.apiorbitRemember() : true;
  data.token = remember ? $('#token').value : '';
  const csv = $('#csvText').value;
  data.csvText = csv.length <= 2000000 ? csv : '';
  data.fileName = data.csvText ? $('#fileName').textContent : '';
  if (!local.set('apiorbit.config.v2', JSON.stringify(data))) {
    data.csvText = ''; data.fileName = ''; // browser storage full: keep everything except the CSV
    local.set('apiorbit.config.v2', JSON.stringify(data));
  }
}

function loadConfig() {
  let data = null;
  try { data = JSON.parse(local.get('apiorbit.config.v2') || 'null'); } catch { /* ignore */ }
  if (!data) return null;
  state.payloadTouched = Boolean(data.payloadTouched);
  SAVED_FIELDS.forEach((id) => { if (data[id] !== undefined) $('#' + id).value = data[id]; });
  SAVED_CHECKS.forEach((id) => { if (data[id] !== undefined) $('#' + id).checked = data[id]; });
  SAVED_RADIOS.forEach((name) => {
    const el = $(`input[name="${name}"][value="${data[name]}"]`);
    if (el) el.checked = true;
  });
  return data;
}

function updateVisibility() {
  const auth = checkedValue('auth');
  const teamToken = state.server.teamTokenAvailable && auth !== 'none';
  const usingTeamToken = teamToken && $('#useTeamToken').checked;
  $('#keyParamField').hidden = auth !== 'query';
  $('#teamTokenRow').hidden = !teamToken;
  $('#tokenField').hidden = auth === 'none' || usingTeamToken;
  $('#concurrencyField').hidden = checkedValue('mode') === 'sequential';
  updateDelayUI();
}

/** Keep the delay hint and the highlighted preset in step with the delay box, the run mode and the row count. */
function updateDelayUI() {
  const delay = numberField('#delay', 500, 0, 60000);
  const sequential = checkedValue('mode') === 'sequential';
  const lanes = numberField('#concurrency', 5, 1, 20);
  const rows = state.records.length;
  const label = (ms) => (ms >= 1000 ? `${ms / 1000} s` : `${ms} ms`);
  $$('#delayPresets .preset').forEach((b) => b.classList.toggle('on', Number(b.dataset.ms) === delay));

  let text;
  if (!delay) text = 'No delay. The next request goes out as soon as the last one finishes.';
  else if (sequential) text = `Waits ${label(delay)} after each request before sending the next.`;
  else text = `Each of the ${lanes} parallel lanes waits ${label(delay)} between its own requests.`;
  if (delay && rows > 1) {
    const waits = sequential ? rows - 1 : Math.max(0, Math.ceil(rows / lanes) - 1);
    const seconds = (waits * delay) / 1000;
    if (seconds >= 1) text += ` About ${Math.round(seconds)} s of waiting across ${rows} rows.`;
  }
  $('#delayHint').textContent = text;
}

/* ------------------------------------------------------------ payload area */
function renderChips() {
  $('#chips').innerHTML = state.columns.map((c) =>
    `<button type="button" class="var" data-col="${escapeHtml(c)}" title="Insert this column">{{${escapeHtml(c)}}}</button>`).join('');
  $('#chipsRow').hidden = !state.columns.length;
}

function insertAtCursor(el, text) {
  const start = el.selectionStart ?? el.value.length;
  const end = el.selectionEnd ?? start;
  el.value = el.value.slice(0, start) + text + el.value.slice(end);
  const pos = start + text.length;
  el.focus();
  try { el.setSelectionRange(pos, pos); } catch { /* not supported: ignore */ }
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

/** Show or hide the payload box, warn about problems, and preview what row 1 will send. */
function updatePayloadUI() {
  const bodyAllowed = !NO_BODY_METHODS.includes($('#method').value);
  $('#payloadField').hidden = !bodyAllowed;
  $('#getNote').hidden = bodyAllowed;
  const note = $('#payloadNote');
  const preview = $('#payloadPreview');
  note.textContent = '';
  preview.hidden = true;

  let cfg;
  try { cfg = readConfig(); } catch { return; } // a bad headers box is reported when you press Send
  const problem = planProblem(cfg);
  if (problem) { if (bodyAllowed) note.textContent = problem; return; }
  if (!state.records.length) return;

  try {
    const spec = buildSpec(state.records[0], cfg);
    if (spec.badBody) { note.textContent = 'Row 1: ' + spec.badBody; return; }
    let address = spec.url || '(your API address)';
    try {
      const u = new URL(spec.url);
      Object.entries(spec.query || {}).forEach(([k, v]) => u.searchParams.set(k, v));
      address = u.toString();
    } catch { /* URL not complete yet */ }
    let text = `${spec.method} ${address}`;
    if (spec.body !== undefined) text += '\n\n' + JSON.stringify(spec.body, null, 2);
    $('#previewCode').textContent = text;
    preview.hidden = false;
  } catch { /* ignore preview errors */ }
}

/* --------------------------------------------------------------- server info */
function hostAllowed(hostname, patterns) {
  const h = hostname.toLowerCase();
  return patterns.some((p) => (p.startsWith('*.') ? h.endsWith(p.slice(1)) : h === p));
}

function renderServerChip() {
  const chip = $('#serverChip');
  const { allowedHosts, passwordRequired } = state.server;
  chip.classList.remove('ok', 'warn');
  if (!state.serverLoaded) {
    chip.textContent = 'Server not reachable';
    chip.classList.add('warn');
  } else if (!allowedHosts.length) {
    chip.textContent = 'Can call any API';
    chip.title = 'No setup needed. Paste any API address in step 1.';
    chip.classList.add('ok');
  } else {
    chip.textContent = allowedHosts.length === 1 ? `Calls ${allowedHosts[0]}` : `Calls ${allowedHosts.length} approved hosts`;
    chip.title = 'Allowed: ' + allowedHosts.join(', ');
    chip.classList.add('ok');
  }
  $('#btnLock').hidden = !passwordRequired;
}

async function loadServerConfig() {
  try {
    const res = await fetch('/api/config');
    state.server = await res.json();
    state.serverLoaded = true;
  } catch { state.serverLoaded = false; }
  renderServerChip();
  updateVisibility();
  checkUrlHint();
  if (state.server.passwordRequired && !state.password) openPasswordModal();
}

function checkUrlHint() {
  const hint = $('#urlHint');
  hint.textContent = '';
  const raw = $('#url').value.trim();
  if (!raw || !state.serverLoaded || !state.server.allowedHosts.length) return;
  try {
    const { hostname } = new URL(raw);
    if (!hostAllowed(hostname, state.server.allowedHosts)) {
      hint.textContent = `${hostname} is not on this server's approved list (${state.server.allowedHosts.join(', ')}). Ask an admin to add it.`;
    }
  } catch { /* incomplete URL while typing */ }
}

/* -------------------------------------------------------------- request run */
function buildSpec(record, cfg) {
  const spec = {
    method: cfg.method,
    url: fillText(cfg.url, record, true),
    headers: cfg.extraHeaders,
    auth: cfg.auth,
    timeoutMs: cfg.timeoutMs,
  };
  if (cfg.bodyAllowed) {
    if (cfg.wholeColumn) {
      const cell = has(record, cfg.wholeColumn) ? String(record[cfg.wholeColumn]).trim() : '';
      try { spec.body = JSON.parse(cell); } catch {
        spec.badBody = `The "${cfg.wholeColumn}" cell is not valid JSON, so nothing was sent for this row.`;
      }
    } else if (cfg.template !== undefined) spec.body = fillValue(cfg.template, record, cfg.coerce);
  } else if (!HAS_PLACEHOLDER.test(cfg.url)) {
    spec.query = record; // GET/DELETE without {{ }} in the address: send every column as a query parameter
  }
  return spec;
}

async function callProxy(spec, signal) {
  const headers = { 'content-type': 'application/json' };
  if (state.password) headers['x-access-password'] = state.password;
  const res = await fetch('/api/proxy', { method: 'POST', headers, body: JSON.stringify(spec), signal });
  let data = null;
  try { data = await res.json(); } catch { /* not JSON */ }

  if (res.status === 401) {
    const err = new Error('The team password is missing or wrong.');
    err.fatal = true; err.code = 'AUTH';
    throw err;
  }
  if (data && data.code) { // the proxy itself refused: retrying will not help
    const err = new Error(data.error || `Proxy error ${res.status}`);
    err.fatal = true;
    throw err;
  }
  if (!res.ok || !data) { // gateway trouble, cold start timeout, etc.: worth retrying
    throw new Error(`The server did not answer properly (HTTP ${res.status}).`);
  }
  return data;
}

function getPath(obj, path) {
  return path.split('.').reduce((o, k) => (o === null || o === undefined ? undefined : o[k]), obj);
}

/** Decide pass or fail. Returns '' for a pass, otherwise the reason. */
/** Pull a short human reason out of a response body ({"message": ...}, {"error": ...}, a failure list, or plain text). */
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

/**
 * A 200 whose body says it failed. Looks (top level and inside "data") for:
 *   a non-empty list called failureList / failedList / failList / failures / errors,
 *   failCount / failedCount / errorCount above 0,
 *   success: false, or status / result set to "error" / "failed".
 * Returns a plain-English reason, or '' when the body looks fine.
 */
function findFailures(json) {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return '';
  const scopes = [json, json.data, json.response, json.result].filter((x) => x && typeof x === 'object' && !Array.isArray(x));
  // 1) A failure list explains the problem best (it holds the reasons), so it wins.
  for (const scope of scopes) {
    for (const [key, value] of Object.entries(scope)) {
      if (Array.isArray(value) && value.length && /^(fail(ed|ure|ures)?(list)?|errors?(list)?)$/.test(key.toLowerCase())) {
        return value.slice(0, 3).map((item) => {
          if (typeof item === 'string') return item;
          const why = item && (item.failReason || item.reason || item.message || item.error || item.errorMessage);
          const ref = item && (item.referenceNumber || item.reference || item.id || item.orderNumber);
          return [ref, why && String(why).trim()].filter(Boolean).join(': ') || JSON.stringify(item).slice(0, 120);
        }).join('; ') + (value.length > 3 ? ` (and ${value.length - 3} more)` : '');
      }
    }
  }
  // 2) Otherwise a counter or flag.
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

/** Decide pass or fail. Returns '' for a pass, otherwise the reason shown in the Problem column. */
function evaluate(response, cfg) {
  const code = response.status;
  if (!cfg.expected.includes(code)) {
    const why = reasonFrom(response.body);
    const label = code >= 500 ? `Server error ${code}` : code >= 400 ? `Error ${code}` : `Unexpected status ${code}`;
    return why ? `${label}: ${why}` : `${label} (a pass needs ${cfg.expected.join(' or ')}).`;
  }
  // The status is fine. A 200 can still carry a failure inside the body.
  if (cfg.checkBody) {
    let json = null;
    try { json = JSON.parse(response.body); } catch { /* not JSON: nothing to inspect */ }
    const found = findFailures(json);
    if (found) return `Status ${code} but the response reports a failure: ${found}`;
  }
  if (cfg.requiredField) {
    let json;
    try { json = JSON.parse(response.body); } catch { return 'The response is not valid JSON.'; }
    const v = getPath(json, cfg.requiredField);
    const empty = v === undefined || v === null || v === '' ||
      (Array.isArray(v) && !v.length) || (typeof v === 'object' && !Array.isArray(v) && !Object.keys(v).length);
    if (empty) return `The response has no value for "${cfg.requiredField}".`;
  }
  return '';
}

async function runRow(row, record, cfg, signal) {
  const spec = buildSpec(record, cfg);
  const result = { row, payload: record, state: 'done', pass: false, status: null, latency: 0, attempts: 0, error: '', request: null, response: null };
  if (spec.badBody) return { ...result, error: spec.badBody };
  const maxAttempts = cfg.retries + 1;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (signal.aborted) return { ...result, state: 'cancelled' };
    result.attempts = attempt;
    let retryable = false;
    const t0 = performance.now();
    try {
      const out = await callProxy(spec, signal);
      result.request = out.request;
      result.response = out.response;
      result.latency = out.durationMs ?? Math.round(performance.now() - t0);
      if (out.networkError) {
        result.status = null;
        result.error = out.networkError;
        retryable = true;
      } else {
        result.status = out.response.status;
        result.error = evaluate(out.response, cfg);
        retryable = result.status >= 500;
      }
    } catch (err) {
      if (signal.aborted) return { ...result, state: 'cancelled' };
      result.latency = Math.round(performance.now() - t0);
      result.error = err.message;
      if (err.fatal) {
        state.fatal = err.message;
        if (err.code === 'AUTH') {
          state.password = '';
          session.remove('bat.pw');
          openPasswordModal();
        }
        state.controller.abort(); // stop the whole run: every row would fail the same way
        break;
      }
      retryable = true;
    }
    if (!result.error) { result.pass = true; break; }
    if (!retryable || attempt === maxAttempts) break;
    await sleep(1000 * attempt, signal);
  }
  return result;
}

async function startRun(rowNumbers) {
  if (state.running) return;
  let cfg;
  try { cfg = readConfig(); } catch (err) { return toast(err.message, 'error'); }
  if (!state.records.length) return toast('Add a CSV first.', 'error');
  if (!cfg.url) return toast('Enter the API address first.', 'error');
  try { new URL(fillText(cfg.url, state.records[0], true)); } catch { return toast('The API address is not valid. Start it with https://', 'error'); }
  const problem = planProblem(cfg);
  if (problem) { toast(problem, 'error'); updatePayloadUI(); return; }
  if (state.server.passwordRequired && !state.password) return openPasswordModal();
  if (cfg.auth.mode !== 'none' && !cfg.auth.token && !cfg.auth.useTeamToken) {
    toast('No token entered. Requests will go out without a login.', 'warn');
  }

  const targets = rowNumbers || state.records.map((_, i) => i + 1);
  if (!rowNumbers) state.results.clear();
  targets.forEach((n) => state.results.set(n, { row: n, payload: state.records[n - 1], state: 'queued' }));
  state.runTargets = targets;
  state.running = true;
  state.fatal = null;
  state.controller = new AbortController();
  state.startedAt = performance.now();
  state.endedAt = 0;
  const ticker = setInterval(updateElapsed, 250);
  renderAll();

  const { signal } = state.controller;
  const doRow = async (n) => {
    state.results.set(n, { ...state.results.get(n), state: 'running' });
    scheduleRender();
    state.results.set(n, await runRow(n, state.records[n - 1], cfg, signal));
    scheduleRender();
  };

  if (cfg.mode === 'sequential') {
    for (let i = 0; i < targets.length && !signal.aborted; i++) {
      await doRow(targets[i]);
      if (i < targets.length - 1 && cfg.delay) await sleep(cfg.delay, signal);
    }
  } else {
    const queue = [...targets];
    const worker = async () => {
      while (!signal.aborted) {
        const n = queue.shift();
        if (n === undefined) break;
        await doRow(n);
        // Same delay in parallel mode: each lane waits before taking its next row.
        if (queue.length && cfg.delay) await sleep(cfg.delay, signal);
      }
    };
    await Promise.all(Array.from({ length: Math.min(cfg.concurrency, targets.length) }, worker));
  }

  // Anything that never finished (the run was stopped) is marked as stopped.
  for (const [n, r] of state.results) {
    if (r.state === 'queued' || r.state === 'running') state.results.set(n, { ...r, state: 'cancelled' });
  }
  clearInterval(ticker);
  state.running = false;
  state.endedAt = performance.now();
  renderAll();
  if (state.fatal) toast(state.fatal, 'error');
}

/* ---------------------------------------------------------------- rendering */
let renderTimer = null;
function scheduleRender() {
  if (renderTimer) return;
  renderTimer = setTimeout(() => { renderTimer = null; renderAll(); }, 100);
}

function renderAll() {
  if (renderTimer) { clearTimeout(renderTimer); renderTimer = null; }
  renderStats();
  renderTape();
  renderTable();
  updateButtons();
}

function currentStats() {
  const all = Array.from(state.results.values());
  const done = all.filter((r) => r.state === 'done');
  const passed = done.filter((r) => r.pass).length;
  const latencies = done.map((r) => r.latency).sort((a, b) => a - b);
  const avg = latencies.length ? latencies.reduce((a, b) => a + b, 0) / latencies.length : 0;
  const p95 = latencies.length ? latencies[Math.floor(0.95 * (latencies.length - 1))] : 0;
  return { all, done, passed, failed: done.length - passed, avg, p95, hasLatency: latencies.length > 0 };
}

function updateElapsed() {
  if (!state.startedAt) { $('#stElapsed').textContent = '–'; return; }
  const ms = (state.endedAt || performance.now()) - state.startedAt;
  $('#stElapsed').textContent = ms >= 60000 ? `${Math.floor(ms / 60000)}m ${Math.round((ms % 60000) / 1000)}s` : `${(ms / 1000).toFixed(1)} s`;
}

function renderStats() {
  const s = currentStats();
  $('#stPassed').textContent = s.passed;
  $('#stFailed').textContent = s.failed;
  $('#stAvg').textContent = s.hasLatency ? fmtMs(s.avg) : '–';
  $('#stP95').textContent = s.hasLatency ? fmtMs(s.p95) : '–';
  updateElapsed();

  $('#cntAll').textContent = s.all.length;
  $('#cntPass').textContent = s.passed;
  $('#cntFail').textContent = s.failed;

  const finished = state.runTargets.filter((n) => state.results.get(n)?.state === 'done').length;
  let text;
  if (!state.records.length) text = 'Add a CSV to begin.';
  else if (!state.results.size) text = `${state.records.length} ${state.records.length === 1 ? 'row is' : 'rows are'} ready. Press Send to start.`;
  else if (state.running) text = `Sending: ${finished} of ${state.runTargets.length} done.`;
  else if (state.fatal) text = `Stopped: ${state.fatal}`;
  else if (finished < state.runTargets.length) text = `Stopped after ${finished} of ${state.runTargets.length} rows.`;
  else text = `Finished. ${s.passed} passed and ${s.failed} failed.`;
  $('#summary').textContent = text;
}

function updateButtons() {
  const s = currentStats();
  $('#btnRun').disabled = state.running || !state.records.length;
  $('#btnStop').disabled = !state.running;
  $('#btnRerun').disabled = state.running || s.failed === 0;
  $('#btnExport').disabled = s.done.length === 0;
  $('#btnRun').textContent = state.running ? 'Sending…' : 'Send all rows';
}

function renderTape() {
  const tape = $('#tape');
  const rows = Array.from(state.results.values()).sort((a, b) => a.row - b.row);
  if (!rows.length) {
    tape.innerHTML = '<span class="tape-empty">Each row becomes one bar. Colour shows pass or fail, height shows response time.</span>';
    tape.setAttribute('aria-label', 'No rows sent yet');
    return;
  }
  tape.style.setProperty('--tick-w', rows.length <= 100 ? '10px' : rows.length <= 400 ? '6px' : '3px');
  const maxLatency = Math.max(1, ...rows.filter((r) => r.state === 'done').map((r) => r.latency));
  tape.innerHTML = rows.map((r) => {
    const cls = r.state === 'done' ? (r.pass ? 'pass' : 'fail') : r.state;
    const h = r.state === 'done' ? 10 + (r.latency / maxLatency) * 32 : 14; // pixel height: 10 to 42
    const label = r.state === 'done' ? `Row ${r.row}: ${r.pass ? 'passed' : 'failed'}, ${fmtMs(r.latency)}` : `Row ${r.row}: ${r.state}`;
    return `<div class="tick ${cls}${r.row === state.selectedRow ? ' selected' : ''}" data-row="${r.row}" style="--h:${h.toFixed(0)}px" title="${label}"></div>`;
  }).join('');
  const s = currentStats();
  tape.setAttribute('aria-label', `${rows.length} rows: ${s.passed} passed, ${s.failed} failed`);
}

function renderTable() {
  const tbody = $('#resultsBody');
  const rows = Array.from(state.results.values())
    .sort((a, b) => a.row - b.row)
    .filter((r) => state.filter === 'all' || (state.filter === 'pass' ? r.state === 'done' && r.pass : r.state === 'done' && !r.pass));
  const shown = rows.slice(0, MAX_TABLE_ROWS);
  const maxLatency = Math.max(1, ...shown.filter((r) => r.state === 'done').map((r) => r.latency));

  tbody.innerHTML = shown.map((r) => {
    const done = r.state === 'done';
    const pill = done
      ? `<span class="pill ${r.pass ? 'pass' : 'fail'}"><i></i>${r.pass ? 'Passed' : 'Failed'}</span>`
      : `<span class="pill ${r.state}"><i></i>${{ queued: 'Waiting', running: 'Sending', cancelled: 'Stopped' }[r.state]}</span>`;
    const http = done ? (r.status ?? 'No reply') : '–';
    const time = done
      ? `<div class="lat"><span class="lat-bar"><b style="width:${Math.max(6, (r.latency / maxLatency) * 100).toFixed(0)}%"></b></span><span class="num">${fmtMs(r.latency)}</span></div>`
      : '–';
    const data = Object.values(r.payload || {}).join('  ');
    const problem = r.error ? (r.attempts > 1 ? `${r.error} (tried ${r.attempts} times)` : r.error) : '';
    return `<tr data-row="${r.row}" tabindex="0"${r.row === state.selectedRow ? ' class="selected"' : ''}>
      <td class="num">${r.row}</td><td>${pill}</td><td class="num">${escapeHtml(http)}</td><td>${time}</td>
      <td class="payload-cell" title="${escapeHtml(JSON.stringify(r.payload))}">${escapeHtml(data)}</td>
      <td class="error-cell" title="${escapeHtml(problem)}">${escapeHtml(problem)}</td></tr>`;
  }).join('');

  $('#emptyResults').hidden = rows.length > 0;
  $('#emptyResults').textContent = !state.results.size ? 'Nothing sent yet.' : state.filter === 'fail' ? 'No failed rows so far.' : 'No passed rows so far.';
  const note = $('#capNote');
  note.hidden = rows.length <= MAX_TABLE_ROWS;
  note.textContent = `Showing the first ${MAX_TABLE_ROWS} of ${rows.length} rows. Use the filters, or download the results for everything.`;
}

function renderData() {
  const summary = $('#dataSummary');
  const wrap = $('#previewWrap');
  if (!state.records.length) {
    summary.textContent = state.columns.length ? 'The CSV has column names but no data rows.' : '';
    wrap.hidden = true;
    return;
  }
  summary.innerHTML = `<b>${state.records.length} ${state.records.length === 1 ? 'row' : 'rows'}</b> loaded`;
  $('#previewHead').innerHTML = `<tr>${state.columns.map((c) => `<th>${escapeHtml(c)}</th>`).join('')}</tr>`;
  $('#previewBody').innerHTML = state.records.slice(0, 3).map((r) =>
    `<tr>${state.columns.map((c) => `<td>${escapeHtml(r[c])}</td>`).join('')}</tr>`).join('');
  wrap.hidden = false;
}

function setData(text) {
  const { columns, records } = parseCSV(text);
  state.columns = columns;
  state.records = records;
  state.results.clear();
  state.runTargets = [];
  state.startedAt = 0;
  state.endedAt = 0;
  // Start the payload with one field per column, unless the user has written their own.
  if (columns.length && (!state.payloadTouched || !$('#payload').value.trim())) {
    $('#payload').value = autoTemplate(columns, state.records);
    state.payloadTouched = false;
  }
  renderChips();
  renderData();
  renderAll();
  updatePayloadUI();
  updateDelayUI();
  saveConfig();
}

/* ------------------------------------------------------------ detail drawer */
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

function prettyJson(text) {
  try { return { text: JSON.stringify(JSON.parse(text), null, 2), json: true }; } catch { return { text, json: false }; }
}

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

function drawerHtml(r) {
  const out = [];
  if (r.state !== 'done') out.push(`<p class="muted" style="margin-top:18px">This row is ${r.state === 'cancelled' ? 'stopped' : r.state}. Details appear when it finishes.</p>`);
  if (r.error) out.push(`<div class="callout"><strong>What went wrong</strong><br>${escapeHtml(r.error)}</div>`);

  if (r.request) {
    out.push(`<h3>What was sent <button class="btn quiet small" type="button" data-copy="curl">Copy as cURL</button></h3>`);
    out.push(`<p class="reqline"><span class="method">${escapeHtml(r.request.method)}</span><code>${escapeHtml(r.request.url)}</code></p>`);
    if (r.request.body !== null && r.request.body !== undefined) out.push('<h4>Payload</h4>' + codeBlock(JSON.stringify(r.request.body, null, 2), true));
    out.push('<h4>Headers</h4>' + codeBlock(JSON.stringify(r.request.headers, null, 2), true));
  } else if (r.state === 'done') {
    out.push('<h3>What was sent</h3><p class="muted">Nothing was sent for this row.</p>');
  }

  if (r.response) {
    const body = prettyJson(r.response.body);
    out.push(`<h3>What came back <button class="btn quiet small" type="button" data-copy="response">Copy body</button></h3>`);
    out.push(`<p><strong class="mono">${r.response.status}</strong> ${escapeHtml(r.response.statusText || '')}</p>`);
    out.push('<h4>Body</h4>' + (body.text ? codeBlock(body.text, body.json) : '<p class="muted">The response body is empty.</p>'));
    out.push('<h4>Headers</h4>' + codeBlock(JSON.stringify(r.response.headers, null, 2), true));
    if (r.response.truncated) out.push('<p class="hint">The body was long, so only the first part is shown.</p>');
  } else if (r.state === 'done') {
    out.push('<h3>What came back</h3><p class="muted">No response came back.</p>');
  }
  return out.join('');
}

function openDrawer(row) {
  const r = state.results.get(row);
  if (!r) return;
  state.selectedRow = row;
  $('#drawerTitle').textContent = `Row ${row}`;
  const done = r.state === 'done';
  $('#drawerMeta').innerHTML = done
    ? `<span class="pill ${r.pass ? 'pass' : 'fail'}"><i></i>${r.pass ? 'Passed' : 'Failed'}</span>` +
      `<span class="mono">${escapeHtml(r.status ?? 'No reply')}</span><span>${fmtMs(r.latency)}</span>` +
      `<span>${r.attempts} ${r.attempts === 1 ? 'try' : 'tries'}</span>`
    : `<span class="pill ${r.state}"><i></i>${r.state}</span>`;
  $('#drawerBody').innerHTML = drawerHtml(r);
  $('#drawer').classList.add('open');
  $('#drawer').setAttribute('aria-hidden', 'false');
  $('#scrim').classList.add('open');
  $('#drawerClose').focus();
  renderTable();
  renderTape();
}

function closeDrawer() {
  $('#drawer').classList.remove('open');
  $('#drawer').setAttribute('aria-hidden', 'true');
  $('#scrim').classList.remove('open');
  state.selectedRow = null;
  renderTable();
  renderTape();
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast('Copied.');
  } catch {
    const area = document.createElement('textarea');
    area.value = text;
    document.body.appendChild(area);
    area.select();
    try { document.execCommand('copy'); toast('Copied.'); } catch { toast('Could not copy. Select the text and copy it by hand.', 'error'); }
    area.remove();
  }
}

/* ------------------------------------------------------------------- export */
function exportCsv() {
  // "payload" is what was actually sent (the filled JSON body), or the CSV row when there was no body.
  const header = ['row', 'payload', 'http_status', 'result', 'latency_ms', 'attempts', 'error'];
  const lines = [header.join(',')];
  Array.from(state.results.values())
    .filter((r) => r.state === 'done')
    .sort((a, b) => a.row - b.row)
    .forEach((r) => {
      const sent = r.request && r.request.body !== null && r.request.body !== undefined ? r.request.body : r.payload;
      lines.push([r.row, JSON.stringify(sent), r.status ?? '', r.pass ? 'PASS' : 'FAIL', r.latency, r.attempts, r.error].map(csvCell).join(','));
    });
  const blob = new Blob([lines.join('\r\n') + '\r\n'], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'results.csv';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

/* ------------------------------------------------------------ small widgets */
function toast(message, kind = '') {
  const el = document.createElement('div');
  el.className = `toast ${kind}`.trim();
  el.textContent = message;
  $('#toasts').appendChild(el);
  setTimeout(() => el.remove(), kind === 'error' ? 9000 : 4500);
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

async function loadFile(file) {
  if (file.size > 5 * 1024 * 1024) return toast('That file is over 5 MB. Split it into smaller files.', 'error');
  const text = await file.text();
  $('#csvText').value = text;
  $('#fileName').textContent = file.name;
  setData(text);
}

/* ---------------------------------------------------------------- new request */
/** Empty every field and the results so the page is ready for a different API. Theme and team password are kept. */
function newRequest() {
  if (state.running) return toast('Stop the current run first, then start a new request.', 'warn');
  const hasWork = state.records.length || state.results.size || $('#url').value.trim() || $('#payload').value.trim();
  if (hasWork) {
    let ok = true;
    try { ok = window.confirm('Start a new request? This clears the address, login, data, payload and results.'); } catch { /* no dialogs: go ahead */ }
    if (!ok) return;
  }
  // Every box goes back to the value written in the HTML.
  [...SAVED_FIELDS, ...(window.apiorbitRemember && window.apiorbitRemember() ? [] : ['token']), 'csvText'].forEach((id) => {
    const el = $('#' + id);
    el.value = el.tagName === 'SELECT' ? el.options[0].value : el.defaultValue;
  });
  SAVED_CHECKS.forEach((id) => { $('#' + id).checked = $('#' + id).defaultChecked; });
  [...SAVED_RADIOS, 'filter'].forEach((name) => { $$(`input[name="${name}"]`).forEach((r) => { r.checked = r.defaultChecked; }); });
  $('#fileName').textContent = '';
  $('#token').type = 'password';
  $('#tokenToggle').textContent = 'Show';
  $('#tokenToggle').setAttribute('aria-pressed', 'false');
  if (!(window.apiorbitRemember && window.apiorbitRemember())) session.remove('bat.token'); // remembered logins survive New
  closeDrawer();
  state.payloadTouched = false;
  state.filter = 'all';
  state.selectedRow = null;
  state.fatal = null;
  setData('');
  onFormChange();
  window.scrollTo({ top: 0, behavior: 'smooth' });
  $('#url').focus();
  toast('Ready for a new request.');
}

/* ------------------------------------------------------------------- wiring */
function onFormChange() {
  saveConfig();
  updateVisibility();
  checkUrlHint();
  updatePayloadUI();
}

function init() {
  const saved = loadConfig() || {};
  const remember = window.apiorbitRemember ? window.apiorbitRemember() : true;
  $('#token').value = session.get('bat.token') || (remember && typeof saved.token === 'string' ? saved.token : '');
  if ($('#token').value && !session.get('bat.token')) session.set('bat.token', $('#token').value);
  applyTheme(local.get('apiorbit.theme') || (window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'));

  // The payload listener must be registered before the page-level one so "touched" is set before saving.
  $('#payload').addEventListener('input', () => { state.payloadTouched = true; });
  $('#payload').addEventListener('focus', () => { state.lastField = 'payload'; });
  $('#url').addEventListener('focus', () => { state.lastField = 'url'; });
  $('#app').addEventListener('input', onFormChange);
  $('#app').addEventListener('change', onFormChange);

  $('#token').addEventListener('input', (e) => session.set('bat.token', e.target.value));
  $('#tokenToggle').addEventListener('click', (e) => {
    const show = $('#token').type === 'password';
    $('#token').type = show ? 'text' : 'password';
    e.currentTarget.textContent = show ? 'Hide' : 'Show';
    e.currentTarget.setAttribute('aria-pressed', String(show));
  });

  $('#chips').addEventListener('click', (e) => {
    const chip = e.target.closest('[data-col]');
    if (!chip) return;
    const bodyAllowed = !NO_BODY_METHODS.includes($('#method').value);
    const target = bodyAllowed && state.lastField === 'payload' ? $('#payload') : $('#url');
    insertAtCursor(target, `{{${chip.dataset.col}}}`);
  });
  $('#delayPresets').addEventListener('click', (e) => {
    const preset = e.target.closest('[data-ms]');
    if (!preset) return;
    $('#delay').value = preset.dataset.ms;
    onFormChange();
  });
  $('#btnFill').addEventListener('click', () => {
    if (!state.columns.length) return toast('Add a CSV first, then this fills in your columns.', 'warn');
    $('#payload').value = autoTemplate(state.columns, state.records);
    state.payloadTouched = false;
    onFormChange();
  });

  let csvTimer = null;
  $('#csvText').addEventListener('input', () => {
    clearTimeout(csvTimer);
    csvTimer = setTimeout(() => { $('#fileName').textContent = ''; setData($('#csvText').value); }, 200);
  });
  $('#fileInput').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (file) await loadFile(file);
    e.target.value = '';
  });
  const drop = $('#drop');
  ['dragenter', 'dragover'].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.add('over'); }));
  ['dragleave', 'drop'].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.remove('over'); }));
  drop.addEventListener('drop', (e) => { const f = e.dataTransfer?.files[0]; if (f) loadFile(f); });
  $('#btnSample').addEventListener('click', async () => {
    try {
      const text = await (await fetch('/sample.csv')).text();
      $('#csvText').value = text;
      $('#fileName').textContent = 'sample.csv';
      setData(text);
    } catch { toast('Could not load the sample file.', 'error'); }
  });

  $('#btnRun').addEventListener('click', () => startRun());
  $('#btnStop').addEventListener('click', () => state.controller?.abort());
  $('#btnRerun').addEventListener('click', () => {
    const failed = Array.from(state.results.values()).filter((r) => r.state === 'done' && !r.pass).map((r) => r.row).sort((a, b) => a - b);
    if (failed.length) startRun(failed);
  });
  $('#btnExport').addEventListener('click', exportCsv);

  $('#filters').addEventListener('change', () => { state.filter = checkedValue('filter'); renderTable(); });
  $('#resultsBody').addEventListener('click', (e) => { const tr = e.target.closest('tr[data-row]'); if (tr) openDrawer(Number(tr.dataset.row)); });
  $('#resultsBody').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { const tr = e.target.closest('tr[data-row]'); if (tr) openDrawer(Number(tr.dataset.row)); }
  });
  $('#tape').addEventListener('click', (e) => { const tick = e.target.closest('.tick'); if (tick) openDrawer(Number(tick.dataset.row)); });
  $('#drawerClose').addEventListener('click', closeDrawer);
  $('#scrim').addEventListener('click', closeDrawer);
  $('#drawerBody').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-copy]');
    const r = state.results.get(state.selectedRow);
    if (!btn || !r) return;
    if (btn.dataset.copy === 'curl' && r.request) copyText(toCurl(r.request));
    if (btn.dataset.copy === 'response' && r.response) copyText(prettyJson(r.response.body).text);
  });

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
    if (e.key === 'Escape') { closeDrawer(); $('#pwModal').hidden = true; }
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !state.running) startRun();
  });

  updateVisibility();
  checkUrlHint();
  renderChips();
  renderData();
  renderAll();
  updatePayloadUI();
  // Bring back the CSV data from last time (the payload and settings are already restored).
  if (typeof saved.csvText === 'string' && saved.csvText.trim()) {
    $('#csvText').value = saved.csvText;
    setData(saved.csvText);
    $('#fileName').textContent = saved.fileName || '';
  }
  loadServerConfig();
}

// If anything in the setup fails, still check the server instead of staying on "Checking…".
try {
  init();
} catch (err) {
  console.error('APIOrbit setup problem:', err);
  try { if (typeof loadServerConfig === 'function') loadServerConfig(); } catch (e) { console.error(e); }
}