'use strict';
/*
 * APIOrbit Sequence: run several APIs one after another. Plain JavaScript, no build step.
 *
 * Each API (a "step") has its own address, login, CSV data, row range and payload. "Run all"
 * runs step 1 on its rows, waits the time set after it, then starts step 2 by itself, and so on.
 * Like the Runner, the browser makes ONE call to /api/proxy per row, so keep the tab open.
 *
 * Where to look when you want to change something:
 *   What a new step starts with ...... newStep
 *   The step editor (HTML) ........... stepHtml, waitHtml
 *   Checks before running ............ stepProblem
 *   The run itself ................... runAll, runStep, runRow, waitBetween
 *   Pass/fail rules .................. evaluate (same rules as the Runner)
 *   results.csv columns .............. exportCsv
 *
 * The small helpers (CSV parsing, {{column}} filling, pass/fail) are copies of the ones in app.js,
 * so the Request and Runner pages are not touched by this page.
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
const TOKEN_REF = '$' + '{API_TOKEN}';
const has = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
const clampNum = (v, fallback, min, max) => {
  const n = Number(v);
  return v === '' || v === null || v === undefined || !Number.isFinite(n) ? fallback : Math.min(max, Math.max(min, n));
};

const safeStore = (kind) => ({
  get(k) { try { return window[kind].getItem(k); } catch { return null; } },
  set(k, v) { try { window[kind].setItem(k, v); return true; } catch { return false; } },
  remove(k) { try { window[kind].removeItem(k); } catch { /* ignore */ } },
});
const local = safeStore('localStorage');
const session = safeStore('sessionStorage');

/** "1 min 30 s", "45 s", "2 h 5 min". */
function fmtDuration(ms) {
  const total = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const parts = [];
  if (h) parts.push(`${h} h`);
  if (m) parts.push(`${m} min`);
  if (s || !parts.length) parts.push(`${s} s`);
  return parts.join(' ');
}
/** Countdown clock "1:05" or "1:02:05". */
function fmtClock(ms) {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

/* -------------------------------------------------------------------- state */
const MAX_TABLE_ROWS = 1000;
const NO_BODY_METHODS = ['GET', 'DELETE'];
const STORE_KEY = 'apiorbit.sequence.v1';
const TOKENS_KEY = 'apiorbit.sequence.tokens';
const MAX_SAVED_CSV = 4000000; // characters of CSV kept in this browser across all steps (browsers allow about 5 MB per site)
/** Tokens are saved with the sequence unless "Remember on this computer" is turned off. */
const rememberTokens = () => (window.apiorbitRemember ? window.apiorbitRemember() : true);

let nextId = 1;
const state = {
  steps: [],
  parsed: new Map(), // step id -> { csv, columns, records }
  running: false,
  controller: null,
  fatal: null,
  halted: '',
  startedAt: 0,
  endedAt: 0,
  progress: new Map(), // step id -> run progress
  runOrder: [], // ids of the steps in the last run
  results: [], // one entry per row sent, across all steps
  filter: 'all',
  stepFilter: 'all',
  selected: null, // index into results
  skipWait: null,
  server: { passwordRequired: false, teamTokenAvailable: false, allowedHosts: [] },
  serverLoaded: false,
  password: session.get('bat.pw') || '',
  csvNotSaved: false,
  single: null, // { id } after you press Run on one API, so the summary can describe it
};

/** Everything a new API step starts with. */
function newStep(overrides = {}) {
  return {
    id: nextId++,
    name: `API ${state.steps.length + 1}`,
    enabled: true,
    open: true,
    method: 'POST',
    url: '',
    authMode: 'shared', // shared | bearer | query | none
    token: '', // never saved to disk, only to this tab
    keyParam: 'api_key',
    csv: '',
    fileName: '',
    rowFrom: '1',
    rowTo: '', // blank = last row
    payload: '',
    payloadTouched: false,
    coerce: false,
    headers: '',
    rowDelay: '500',
    concurrency: '1',
    retries: '2',
    timeout: '10',
    expected: '200, 201',
    requiredField: '',
    checkBody: true,
    waitValue: '30',
    waitUnit: 's', // s | m
    ...overrides,
  };
}

const stepById = (id) => state.steps.find((s) => s.id === id);
/** The name shown for an API: what the user typed, or "API 3" when the name box is empty. */
const nameOf = (step) => (step && String(step.name || '').trim()) || (step ? `API ${state.steps.indexOf(step) + 1}` : 'the next API');
const stepIndex = (id) => state.steps.findIndex((s) => s.id === id);

/* ------------------------------------------------- {{column}} placeholders */
const PLACEHOLDER = /\{\{\s*([^{}]+?)\s*\}\}/g;
const HAS_PLACEHOLDER = /\{\{\s*[^{}]+?\s*\}\}/;
const EXACT_PLACEHOLDER = /^\{\{\s*([^{}]+?)\s*\}\}$/;
const placeholderNames = (text) => Array.from(String(text).matchAll(PLACEHOLDER), (m) => m[1]);

function fillText(text, record, encode) {
  return String(text).replace(PLACEHOLDER, (whole, name) =>
    has(record, name) ? (encode ? encodeURIComponent(record[name]) : record[name]) : whole);
}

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

function autoTemplate(columns, records) {
  if (columns.length === 1 && records && records[0] && looksLikeJson(records[0][columns[0]])) return `{{${columns[0]}}}`;
  return JSON.stringify(Object.fromEntries(columns.map((c) => [c, `{{${c}}}`])), null, 2);
}

/* ---------------------------------------------------------------------- CSV */
function parseCSV(text) {
  text = String(text || '').replace(/^﻿/, '');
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
  const records = filled.slice(1).map((r) => Object.fromEntries(columns.map((h, i) => [h, (r[i] ?? '').trim()])));
  return { columns, records };
}

function csvCell(value) {
  let s = value === null || value === undefined ? '' : String(value);
  if (typeof value === 'string' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** The step's CSV, parsed once and cached until the text changes. */
function dataOf(step) {
  const cached = state.parsed.get(step.id);
  if (cached && cached.csv === step.csv) return cached;
  const parsed = { csv: step.csv, ...parseCSV(step.csv) };
  state.parsed.set(step.id, parsed);
  return parsed;
}

/**
 * The rows this step will send, as [{ row, record }]. Row numbers are the CSV row numbers.
 * A step with no CSV sends ONE request (row 1) with the payload exactly as written.
 */
function rowsOf(step) {
  const { columns, records } = dataOf(step);
  if (!columns.length) return [{ row: 1, record: {} }];
  const from = Math.round(clampNum(step.rowFrom, 1, 1, Math.max(1, records.length)));
  const to = Math.round(clampNum(step.rowTo, records.length, 1, records.length));
  const out = [];
  for (let n = from; n <= to; n++) out.push({ row: n, record: records[n - 1] });
  return out;
}

const waitMsOf = (step) => clampNum(step.waitValue, 0, 0, 1e6) * (step.waitUnit === 'm' ? 60000 : 1000);

/* ------------------------------------------------------------ step settings */
function authFor(step) {
  const shared = {
    mode: checkedValue('auth'),
    token: $('#token').value.trim(),
    keyParam: $('#keyParam').value.trim() || 'api_key',
    useTeamToken: state.server.teamTokenAvailable && $('#useTeamToken').checked,
  };
  if (step.authMode === 'shared') return shared;
  return { mode: step.authMode, token: String(step.token || '').trim(), keyParam: String(step.keyParam || '').trim() || 'api_key', useTeamToken: false };
}

/** Turn a step's boxes into the settings used to send it. Throws a plain-English error for bad headers. */
function configOf(step) {
  let extraHeaders = {};
  const rawHeaders = String(step.headers || '').trim();
  if (rawHeaders) {
    try {
      extraHeaders = JSON.parse(rawHeaders);
      if (!extraHeaders || typeof extraHeaders !== 'object' || Array.isArray(extraHeaders)) throw new Error();
    } catch {
      throw new Error('Extra headers must be a JSON object, for example {"X-Env": "staging"}.');
    }
  }
  const expected = String(step.expected || '').split(/[\s,]+/).map(Number).filter((n) => Number.isInteger(n) && n >= 100 && n < 600);
  const method = step.method;
  const bodyAllowed = !NO_BODY_METHODS.includes(method);
  const templateRaw = String(step.payload || '').trim();
  const whole = bodyAllowed && templateRaw.match(EXACT_PLACEHOLDER);
  const wholeColumn = whole ? whole[1] : '';
  let template;
  let templateError = '';
  if (bodyAllowed && templateRaw && !wholeColumn) {
    try { template = JSON.parse(templateRaw); } catch {
      templateError = 'The payload is not valid JSON yet. Check the commas and brackets, and keep each {{column}} inside quotes, like "{{email}}".';
    }
  }
  return {
    method,
    url: String(step.url || '').trim(),
    bodyAllowed,
    template,
    wholeColumn,
    templateRaw,
    templateError,
    coerce: step.coerce,
    checkBody: step.checkBody,
    auth: authFor(step),
    extraHeaders,
    delay: clampNum(step.rowDelay, 0, 0, 60000),
    concurrency: Math.round(clampNum(step.concurrency, 1, 1, 20)),
    retries: Math.round(clampNum(step.retries, 2, 0, 5)),
    timeoutMs: clampNum(step.timeout, 10, 1, 25) * 1000,
    expected: expected.length ? expected : [200, 201],
    requiredField: String(step.requiredField || '').trim(),
  };
}

/** Plain-English reason this step cannot run, or '' when it is ready. */
function stepProblem(step) {
  let cfg;
  try { cfg = configOf(step); } catch (err) { return err.message; }
  if (!cfg.url) return 'Enter the API address.';
  const { columns, records } = dataOf(step);
  if (columns.length && !records.length) return 'The CSV has column names but no data rows.';
  const first = rowsOf(step)[0];
  if (!first) return 'No rows in the chosen range.';
  try {
    const u = new URL(fillText(cfg.url, first.record, true));
    if (!/^https?:$/.test(u.protocol)) throw new Error();
  } catch { return 'The API address is not valid. Start it with https://'; }
  if (cfg.templateError) return cfg.templateError;
  const used = new Set([...placeholderNames(cfg.url), ...(cfg.bodyAllowed ? placeholderNames(cfg.templateRaw) : [])]);
  const missing = [...used].filter((n) => !columns.includes(n));
  if (missing.length) {
    const names = missing.map((n) => `{{${n}}}`).join(', ');
    return columns.length
      ? `${names} ${missing.length === 1 ? 'does' : 'do'} not match a CSV column. The columns are: ${columns.join(', ')}.`
      : `${names} needs a CSV. Add data to this API, or write fixed values instead.`;
  }
  const from = Number(step.rowFrom);
  const to = Number(step.rowTo);
  if (columns.length && step.rowFrom !== '' && from > records.length) return `"From row" is past the last row of the CSV (${records.length}).`;
  if (columns.length && step.rowTo !== '' && Number.isFinite(from) && Number.isFinite(to) && to < from) return '"To row" is before "From row".';
  return '';
}

/* ------------------------------------------------------------- persistence */
let saveTimer = null;
function saveSoon() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNow, 250);
}

/** Every step's settings, payload, CSV and (if allowed) its own token. "Save as file" never includes tokens. */
function serializeSteps(includeCsv, includeTokens = false) {
  return state.steps.map((s) => {
    const { id, token, ...rest } = s;
    if (includeTokens && token) rest.token = token;
    if (!includeCsv) { rest.csv = ''; rest.fileName = ''; }
    return rest;
  });
}

function saveNow() {
  clearTimeout(saveTimer);
  const csvSize = state.steps.reduce((n, s) => n + s.csv.length, 0);
  const includeCsv = csvSize <= MAX_SAVED_CSV;
  state.csvNotSaved = !includeCsv;
  const keepTokens = rememberTokens();
  const data = {
    savedAt: new Date().toISOString(),
    auth: checkedValue('auth'),
    keyParam: $('#keyParam').value,
    sharedToken: keepTokens ? $('#token').value : '',
    useTeamToken: $('#useTeamToken').checked,
    stopOnFail: $('#stopOnFail').checked,
    loginOpen: $('#loginCard') ? $('#loginCard').classList.contains('open') : true,
    steps: serializeSteps(includeCsv, keepTokens),
  };
  // Everything for the Sequence page is kept in this one record in the browser's local storage.
  if (!local.set(STORE_KEY, JSON.stringify(data))) {
    data.steps = serializeSteps(false, keepTokens); // too big: keep everything except the CSV data
    state.csvNotSaved = true;
    local.set(STORE_KEY, JSON.stringify(data));
  }
  const tokens = {};
  state.steps.forEach((s, i) => { if (s.token) tokens[i] = s.token; });
  session.set(TOKENS_KEY, JSON.stringify(tokens));
  renderStepCount();
}

/** Accept a step from storage or a file, keeping only known fields with sensible values. */
function cleanStep(raw) {
  const base = newStep();
  if (!raw || typeof raw !== 'object') return base;
  for (const key of Object.keys(base)) {
    if (key === 'id' || !has(raw, key)) continue;
    const want = typeof base[key];
    const v = raw[key];
    if (want === 'boolean') base[key] = Boolean(v);
    else if (want === 'string' && (typeof v === 'string' || typeof v === 'number')) base[key] = String(v);
  }
  if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(base.method)) base.method = 'POST';
  if (!['shared', 'bearer', 'query', 'none'].includes(base.authMode)) base.authMode = 'shared';
  if (!['s', 'm'].includes(base.waitUnit)) base.waitUnit = 's';
  return base;
}

function loadSaved() {
  let data = null;
  try { data = JSON.parse(local.get(STORE_KEY) || 'null'); } catch { /* ignore */ }
  let tokens = {};
  try { tokens = JSON.parse(session.get(TOKENS_KEY) || '{}') || {}; } catch { /* ignore */ }
  if (data && Array.isArray(data.steps) && data.steps.length) {
    state.steps = [];
    data.steps.forEach((raw, i) => {
      const s = cleanStep(raw);
      const tabToken = typeof tokens[i] === 'string' ? tokens[i] : ''; // older saves kept tokens per tab
      s.token = rememberTokens() ? (s.token || tabToken) : tabToken;
      state.steps.push(s);
    });
    state.savedSharedToken = rememberTokens() && typeof data.sharedToken === 'string' ? data.sharedToken : '';
    const authEl = $(`input[name="auth"][value="${data.auth}"]`);
    if (authEl) authEl.checked = true;
    if (typeof data.keyParam === 'string') $('#keyParam').value = data.keyParam;
    $('#useTeamToken').checked = Boolean(data.useTeamToken);
    $('#stopOnFail').checked = Boolean(data.stopOnFail);
  } else {
    state.steps = [];
    state.steps.push(newStep({ name: 'API 1' }));
    state.steps.push(newStep({ name: 'API 2', open: false }));
  }
}

/* ------------------------------------------------------------- step editor */
const METHODS = ['POST', 'GET', 'PUT', 'PATCH', 'DELETE'];
const opt = (value, label, current) => `<option value="${value}"${value === current ? ' selected' : ''}>${label}</option>`;
const chk = (on) => (on ? ' checked' : '');
const val = (v) => `value="${escapeHtml(v)}"`;

function stepHtml(step, i) {
  const id = step.id;
  const p = (f) => `s${id}-${f}`; // unique element ids for labels
  return `
  <article class="seq-step${step.enabled ? '' : ' off'}${step.open ? ' open' : ''}" data-id="${id}">
    <header class="seq-step-head">
      <label class="seq-on" title="Include this API when you press Run all">
        <input type="checkbox" data-f="enabled"${chk(step.enabled)} aria-label="Include ${escapeHtml(nameOf(step))} in the run">
      </label>
      <span class="seq-num" aria-hidden="true">${i + 1}</span>
      <span class="seq-name-wrap" title="Click to rename this API">
        <input class="seq-name" type="text" data-f="name" ${val(step.name)} placeholder="API ${i + 1}" aria-label="Name of API ${i + 1}" spellcheck="false" maxlength="80">
        <svg class="seq-pencil" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20h4L19 9l-4-4L4 16v4zM14 6l4 4"/></svg>
      </span>
      <span class="seq-sum" data-part="sum"></span>
      <div class="seq-tools">
        <button type="button" class="seq-runone" data-act="runone" title="Send this API's rows now, on its own, without waiting for the others"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.5v13l10.5-6.5z"/></svg>Run</button>
        <button type="button" class="icon-btn" data-act="up" title="Move up" aria-label="Move up"${i === 0 ? ' disabled' : ''}><svg viewBox="0 0 24 24"><path d="M12 19V5M6 11l6-6 6 6"/></svg></button>
        <button type="button" class="icon-btn" data-act="down" title="Move down" aria-label="Move down"${i === state.steps.length - 1 ? ' disabled' : ''}><svg viewBox="0 0 24 24"><path d="M12 5v14M6 13l6 6 6-6"/></svg></button>
        <button type="button" class="icon-btn" data-act="copy" title="Duplicate" aria-label="Duplicate"><svg viewBox="0 0 24 24"><rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/></svg></button>
        <button type="button" class="icon-btn danger" data-act="remove" title="Remove" aria-label="Remove"><svg viewBox="0 0 24 24"><path d="M5 7h14M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3"/></svg></button>
        <button type="button" class="icon-btn seq-toggle" data-act="toggle" aria-expanded="${step.open}" title="Show or hide settings" aria-label="Show or hide settings"><svg viewBox="0 0 24 24"><path d="M6 9l6 6 6-6"/></svg></button>
      </div>
    </header>

    <div class="seq-step-body"${step.open ? '' : ' hidden'}>
      <div class="field">
        <label for="${p('url')}">API address</label>
        <div class="url-row">
          <select data-f="method" aria-label="Request type">${METHODS.map((m) => opt(m, m, step.method)).join('')}</select>
          <input id="${p('url')}" class="mono" type="url" data-f="url" ${val(step.url)} placeholder="https://api.example.com/v1/users" autocomplete="off" spellcheck="false">
        </div>
      </div>

      <div class="seq-two">
        <div class="field">
          <label for="${p('auth')}">Login</label>
          <select id="${p('auth')}" data-f="authMode">
            ${opt('shared', 'Shared login (step 1)', step.authMode)}
            ${opt('bearer', 'Its own bearer token', step.authMode)}
            ${opt('query', 'Its own API key in the URL', step.authMode)}
            ${opt('none', 'No login', step.authMode)}
          </select>
        </div>
        <div class="field" data-part="keyParam"${step.authMode === 'query' ? '' : ' hidden'}>
          <label for="${p('kp')}">Key name in the URL</label>
          <input id="${p('kp')}" class="mono" type="text" data-f="keyParam" ${val(step.keyParam)} autocomplete="off" spellcheck="false">
        </div>
      </div>
      <div class="field" data-part="token"${step.authMode === 'bearer' || step.authMode === 'query' ? '' : ' hidden'}>
        <label for="${p('tok')}">Token for this API</label>
        <input id="${p('tok')}" class="mono" type="password" data-f="token" ${val(step.token)} autocomplete="off" spellcheck="false" placeholder="Paste it here">
      </div>

      <div class="seq-data">
        <div class="label-row">
          <span class="label">Data (CSV)</span>
          <span class="seq-data-btns">
            <label class="btn quiet small seq-file-pick"><input type="file" data-f="file" accept=".csv,text/csv,.txt">Choose CSV</label>
            <button type="button" class="btn quiet small" data-act="sample">Sample data</button>
            <button type="button" class="btn quiet small" data-act="clearcsv">Clear</button>
          </span>
        </div>
        <textarea class="mono" rows="3" data-f="csv" placeholder="name,email&#10;Alice,alice@example.com&#10;(optional: with no CSV this API is called once)" spellcheck="false" aria-label="CSV data for ${escapeHtml(nameOf(step))}">${escapeHtml(step.csv)}</textarea>
        <p class="hint" data-part="dataSum"></p>
        <div class="seq-range" data-part="range">
          <div class="field">
            <label for="${p('from')}">From row</label>
            <input id="${p('from')}" class="mono" type="number" min="1" data-f="rowFrom" ${val(step.rowFrom)} inputmode="numeric">
          </div>
          <div class="field">
            <label for="${p('to')}">To row</label>
            <input id="${p('to')}" class="mono" type="number" min="1" data-f="rowTo" ${val(step.rowTo)} placeholder="last" inputmode="numeric">
          </div>
          <div class="presets" role="group" aria-label="Quick row counts">
            <button type="button" class="preset" data-rows="all">All</button>
            <button type="button" class="preset" data-rows="1">First 1</button>
            <button type="button" class="preset" data-rows="10">First 10</button>
            <button type="button" class="preset" data-rows="100">First 100</button>
          </div>
        </div>
      </div>

      <div class="field" data-part="payloadField">
        <div class="label-row">
          <label for="${p('payload')}">Payload (the JSON body)</label>
          <button type="button" class="btn quiet small" data-act="fill">Reset from my columns</button>
        </div>
        <textarea id="${p('payload')}" class="mono" rows="5" data-f="payload" placeholder='{&#10;  "name": "{{name}}"&#10;}' spellcheck="false">${escapeHtml(step.payload)}</textarea>
        <div class="chips" data-part="chips"></div>
        <label class="check"><input type="checkbox" data-f="coerce"${chk(step.coerce)}><span>Send 42, true and false as numbers and booleans, not text</span></label>
      </div>
      <p class="note info" data-part="getNote" hidden><strong>${escapeHtml(step.method)} has no body.</strong> CSV columns are added to the address, or write <code>{{column}}</code> in it.</p>

      <details class="more">
        <summary>More options</summary>
        <div class="more-grid">
          <div class="field wide">
            <label for="${p('h')}">Extra headers (JSON, optional)</label>
            <textarea id="${p('h')}" class="mono" rows="2" data-f="headers" placeholder='{"X-Env": "staging"}' spellcheck="false">${escapeHtml(step.headers)}</textarea>
          </div>
          <div class="field">
            <label for="${p('rd')}">Delay between rows (ms)</label>
            <input id="${p('rd')}" class="mono" type="number" min="0" max="60000" step="50" data-f="rowDelay" ${val(step.rowDelay)}>
          </div>
          <div class="field">
            <label for="${p('cc')}">Rows at once</label>
            <input id="${p('cc')}" class="mono" type="number" min="1" max="20" data-f="concurrency" ${val(step.concurrency)}>
          </div>
          <div class="field">
            <label for="${p('rt')}">Retry failures</label>
            <input id="${p('rt')}" class="mono" type="number" min="0" max="5" data-f="retries" ${val(step.retries)}>
          </div>
          <div class="field">
            <label for="${p('to2')}">Give up after (seconds)</label>
            <input id="${p('to2')}" class="mono" type="number" min="1" max="25" data-f="timeout" ${val(step.timeout)}>
          </div>
          <div class="field">
            <label for="${p('ex')}">A row passes when the status is</label>
            <input id="${p('ex')}" class="mono" type="text" data-f="expected" ${val(step.expected)} autocomplete="off">
          </div>
          <div class="field">
            <label for="${p('rf')}">and the response contains</label>
            <input id="${p('rf')}" class="mono" type="text" data-f="requiredField" ${val(step.requiredField)} placeholder="optional, e.g. id" autocomplete="off" spellcheck="false">
          </div>
          <label class="check wide"><input type="checkbox" data-f="checkBody"${chk(step.checkBody)}><span>Fail a 200 when the response lists failures (a non-empty <code>failureList</code>, <code>failCount</code> above 0, <code>success: false</code>)</span></label>
        </div>
      </details>

      <p class="note warn" data-part="problem" aria-live="polite"></p>
    </div>
  </article>`;
}

/** The connector between two steps: how long to wait after this step before the next starts. */
function waitHtml(step) {
  return `
  <div class="seq-wait" data-id="${step.id}">
    <svg class="seq-wait-icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="13" r="8"/><path d="M12 9v4l2.5 2.5M9 2h6"/></svg>
    <label for="w${step.id}" class="seq-wait-label">Then wait</label>
    <input id="w${step.id}" class="mono" type="number" min="0" step="1" data-f="waitValue" ${val(step.waitValue)} inputmode="numeric">
    <select data-f="waitUnit" aria-label="Unit">${opt('s', 'seconds', step.waitUnit)}${opt('m', 'minutes', step.waitUnit)}</select>
    <span class="seq-wait-label">before the next API</span>
    <span class="presets" role="group" aria-label="Wait presets">
      <button type="button" class="preset" data-wait="0">None</button>
      <button type="button" class="preset" data-wait="30s">30 s</button>
      <button type="button" class="preset" data-wait="1m">1 min</button>
      <button type="button" class="preset" data-wait="5m">5 min</button>
    </span>
  </div>`;
}

function renderSteps() {
  const box = $('#steps');
  box.innerHTML = state.steps.map((s, i) => stepHtml(s, i) + (i < state.steps.length - 1 ? waitHtml(s) : '')).join('');
  state.steps.forEach(refreshStep);
  renderStepCount();
  renderStepFilter();
  renderTrack();
  setEditorLocked(state.running);
}

/** Update the parts of one step that depend on its values, without redrawing its inputs. */
function refreshStep(step) {
  const el = $(`.seq-step[data-id="${step.id}"]`);
  if (!el) return;
  const { columns, records } = dataOf(step);
  const rows = rowsOf(step);
  const bodyAllowed = !NO_BODY_METHODS.includes(step.method);
  const problem = stepProblem(step);

  el.classList.toggle('off', !step.enabled);
  el.classList.toggle('bad', Boolean(problem) && step.enabled);
  $('[data-part="keyParam"]', el).hidden = step.authMode !== 'query';
  $('[data-part="token"]', el).hidden = !(step.authMode === 'bearer' || step.authMode === 'query');
  $('[data-part="payloadField"]', el).hidden = !bodyAllowed;
  const getNote = $('[data-part="getNote"]', el);
  getNote.hidden = bodyAllowed;
  getNote.querySelector('strong').textContent = `${step.method} has no body.`;
  $('[data-part="range"]', el).hidden = !columns.length;

  const dataSum = $('[data-part="dataSum"]', el);
  if (!columns.length) dataSum.textContent = 'No CSV: this API is called once with the payload as written.';
  else if (!records.length) dataSum.textContent = 'The CSV has column names but no data rows.';
  else {
    const name = step.fileName ? `${step.fileName}: ` : '';
    dataSum.textContent = `${name}${records.length} ${records.length === 1 ? 'row' : 'rows'} loaded, ${rows.length} will be sent` +
      (rows.length && rows.length < records.length ? ` (rows ${rows[0].row} to ${rows[rows.length - 1].row}).` : '.');
  }
  $$('[data-rows]', el).forEach((b) => {
    const v = b.dataset.rows;
    const on = v === 'all' ? (step.rowFrom === '1' || step.rowFrom === '') && step.rowTo === '' : (step.rowFrom === '1' && step.rowTo === v);
    b.classList.toggle('on', on);
  });

  $('[data-part="chips"]', el).innerHTML = columns.map((c) =>
    `<button type="button" class="var" data-col="${escapeHtml(c)}" title="Insert this column">{{${escapeHtml(c)}}}</button>`).join('');

  $('[data-part="problem"]', el).textContent = step.enabled ? problem : '';

  const sum = $('[data-part="sum"]', el);
  let host = '';
  try { host = new URL(step.url).host; } catch { host = ''; }
  const parts = [step.method];
  if (host) parts.push(host);
  parts.push(columns.length ? `${rows.length} ${rows.length === 1 ? 'row' : 'rows'}` : '1 call');
  sum.textContent = step.enabled ? parts.join(' · ') : 'Turned off';
  sum.classList.toggle('warn', Boolean(problem) && step.enabled);
  sum.title = problem || '';

  const wait = $(`.seq-wait[data-id="${step.id}"]`);
  if (wait) {
    const ms = waitMsOf(step);
    $$('[data-wait]', wait).forEach((b) => b.classList.toggle('on', parseWaitPreset(b.dataset.wait) === ms));
    const i = stepIndex(step.id);
    const used = step.enabled && state.steps.slice(i + 1).some((s) => s.enabled);
    wait.classList.toggle('unused', !used);
    wait.title = used ? '' : 'Not used: this API is turned off, or no API after it is turned on.';
  }
}

function parseWaitPreset(text) {
  const m = String(text).match(/^(\d+)([sm]?)$/);
  if (!m) return 0;
  return Number(m[1]) * (m[2] === 'm' ? 60000 : 1000);
}

function renderStepCount() {
  const on = state.steps.filter((s) => s.enabled);
  const waits = on.slice(0, -1).reduce((n, s) => n + waitMsOf(s), 0);
  let text = `${state.steps.length} ${state.steps.length === 1 ? 'API' : 'APIs'}`;
  if (on.length !== state.steps.length) text += `, ${on.length} turned on`;
  if (waits) text += `. Waits add up to ${fmtDuration(waits)}.`;
  if (state.csvNotSaved) text += ' The CSV data is too large to remember after you close the tab.';
  $('#stepCount').textContent = text;
}

function renderStepFilter() {
  const sel = $('#stepFilter');
  const current = state.stepFilter;
  sel.innerHTML = '<option value="all">All APIs</option>' +
    state.steps.map((s, i) => `<option value="${s.id}">${i + 1}. ${escapeHtml(nameOf(s))}</option>`).join('');
  sel.value = state.steps.some((s) => String(s.id) === current) ? current : 'all';
  state.stepFilter = sel.value;
}

function setEditorLocked(locked) {
  $('#steps').classList.toggle('locked', locked);
  $$('#steps input, #steps select, #steps textarea, #steps button, #btnAddStep, #btnNew, #loadSeqInput').forEach((el) => {
    if (locked) { el.dataset.wasDisabled = el.disabled ? '1' : ''; el.disabled = true; }
    else if (el.dataset.wasDisabled !== undefined) { el.disabled = el.dataset.wasDisabled === '1'; delete el.dataset.wasDisabled; }
  });
  $$('.seq-file-pick').forEach((el) => el.classList.toggle('disabled', locked));
}

/* --- editor events --- */
function onStepInput(e) {
  const target = e.target;
  const f = target.dataset.f;
  if (!f || f === 'file') return;
  const holder = target.closest('[data-id]');
  const step = holder && stepById(Number(holder.dataset.id));
  if (!step) return;
  step[f] = target.type === 'checkbox' ? target.checked : target.value;

  if (f === 'payload') step.payloadTouched = true;
  if (f === 'csv') { step.fileName = ''; applyCsv(step, false); }
  if (f === 'name') {
    renderStepFilter(); renderTrack();
  }
  if (f === 'method' || f === 'enabled' || f === 'url' || f === 'waitValue' || f === 'waitUnit') renderTrack();
  if (f === 'enabled') state.steps.forEach(refreshStep); else refreshStep(step);
  renderStepCount();
  if (!state.running) renderStats();
  saveSoon();
}

/** After new CSV text: fill the payload with one field per column, unless the user wrote their own. */
function applyCsv(step, redraw = true) {
  const { columns, records } = dataOf(step);
  if (columns.length && (!step.payloadTouched || !step.payload.trim())) {
    step.payload = autoTemplate(columns, records);
    step.payloadTouched = false;
    const box = $(`.seq-step[data-id="${step.id}"] [data-f="payload"]`);
    if (box) box.value = step.payload;
  }
  if (redraw) {
    const box = $(`.seq-step[data-id="${step.id}"] [data-f="csv"]`);
    if (box) box.value = step.csv;
  }
  refreshStep(step);
  renderTrack();
}

async function onStepClick(e) {
  const holder = e.target.closest('[data-id]');
  const step = holder && stepById(Number(holder.dataset.id));
  if (!step || state.running) return;
  const i = stepIndex(step.id);

  const chip = e.target.closest('[data-col]');
  if (chip) {
    const el = $(`.seq-step[data-id="${step.id}"]`);
    const bodyAllowed = !NO_BODY_METHODS.includes(step.method);
    const target = bodyAllowed && lastField.get(step.id) !== 'url' ? $('[data-f="payload"]', el) : $('[data-f="url"]', el);
    insertAtCursor(target, `{{${chip.dataset.col}}}`);
    return;
  }
  const rowsBtn = e.target.closest('[data-rows]');
  if (rowsBtn) {
    step.rowFrom = '1';
    step.rowTo = rowsBtn.dataset.rows === 'all' ? '' : rowsBtn.dataset.rows;
    const el = $(`.seq-step[data-id="${step.id}"]`);
    $('[data-f="rowFrom"]', el).value = step.rowFrom;
    $('[data-f="rowTo"]', el).value = step.rowTo;
    refreshStep(step); renderTrack(); saveSoon();
    return;
  }
  const waitBtn = e.target.closest('[data-wait]');
  if (waitBtn) {
    const m = waitBtn.dataset.wait.match(/^(\d+)([sm]?)$/);
    step.waitValue = m[1];
    step.waitUnit = m[2] || 's';
    const w = $(`.seq-wait[data-id="${step.id}"]`);
    $('[data-f="waitValue"]', w).value = step.waitValue;
    $('[data-f="waitUnit"]', w).value = step.waitUnit;
    refreshStep(step); renderStepCount(); renderTrack(); saveSoon();
    return;
  }

  const act = e.target.closest('[data-act]')?.dataset.act;
  if (!act) return;
  if (act === 'runone') return runOne(step);
  if (act === 'toggle') {
    step.open = !step.open;
    const el = $(`.seq-step[data-id="${step.id}"]`);
    el.classList.toggle('open', step.open);
    $('.seq-step-body', el).hidden = !step.open;
    $('[data-act="toggle"]', el).setAttribute('aria-expanded', String(step.open));
    saveSoon();
  } else if (act === 'up' || act === 'down') {
    const j = act === 'up' ? i - 1 : i + 1;
    if (j < 0 || j >= state.steps.length) return;
    [state.steps[i], state.steps[j]] = [state.steps[j], state.steps[i]];
    clearRunView();
    renderSteps(); saveSoon();
    $(`.seq-step[data-id="${step.id}"] [data-act="${act}"]`)?.focus();
  } else if (act === 'copy') {
    const { id, ...rest } = step;
    const copy = newStep({ ...rest, name: `${nameOf(step)} copy`, open: true });
    state.steps.splice(i + 1, 0, copy);
    clearRunView();
    renderSteps(); saveSoon();
    $(`.seq-step[data-id="${copy.id}"] .seq-name`)?.select();
  } else if (act === 'remove') {
    if (state.steps.length === 1) return toast('A sequence needs at least one API. Use New to clear it instead.', 'warn');
    const hasWork = step.url.trim() || step.csv.trim() || step.payload.trim();
    if (hasWork) {
      let ok = true;
      try { ok = window.confirm(`Remove "${nameOf(step)}"?`); } catch { /* no dialogs */ }
      if (!ok) return;
    }
    state.steps.splice(i, 1);
    state.parsed.delete(step.id);
    clearRunView();
    renderSteps(); saveSoon();
  } else if (act === 'fill') {
    const { columns, records } = dataOf(step);
    if (!columns.length) return toast('Add a CSV to this API first, then this fills in its columns.', 'warn');
    step.payload = autoTemplate(columns, records);
    step.payloadTouched = false;
    $(`.seq-step[data-id="${step.id}"] [data-f="payload"]`).value = step.payload;
    refreshStep(step); saveSoon();
  } else if (act === 'sample') {
    try {
      step.csv = await (await fetch('/sample.csv')).text();
      step.fileName = 'sample.csv';
      applyCsv(step); saveSoon();
    } catch { toast('Could not load the sample file.', 'error'); }
  } else if (act === 'clearcsv') {
    step.csv = '';
    step.fileName = '';
    step.rowFrom = '1';
    step.rowTo = '';
    const el = $(`.seq-step[data-id="${step.id}"]`);
    $('[data-f="rowFrom"]', el).value = '1';
    $('[data-f="rowTo"]', el).value = '';
    applyCsv(step); saveSoon();
  }
}

const lastField = new Map(); // step id -> 'url' | 'payload' (where column chips insert)

function insertAtCursor(el, text) {
  const start = el.selectionStart ?? el.value.length;
  const end = el.selectionEnd ?? start;
  el.value = el.value.slice(0, start) + text + el.value.slice(end);
  const pos = start + text.length;
  el.focus();
  try { el.setSelectionRange(pos, pos); } catch { /* ignore */ }
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

async function onStepFile(e) {
  const input = e.target;
  if (input.dataset.f !== 'file') return;
  const step = stepById(Number(input.closest('[data-id]')?.dataset.id));
  const file = input.files[0];
  input.value = '';
  if (!step || !file) return;
  if (file.size > 5 * 1024 * 1024) return toast('That file is over 5 MB. Split it into smaller files.', 'error');
  step.csv = await file.text();
  step.fileName = file.name;
  applyCsv(step);
  saveSoon();
}

/* --------------------------------------------------------------- server info */
function renderServerChip() {
  const chip = $('#serverChip');
  const { allowedHosts, passwordRequired } = state.server;
  chip.classList.remove('ok', 'warn');
  if (!state.serverLoaded) {
    chip.textContent = 'Server not reachable';
    chip.classList.add('warn');
  } else if (!allowedHosts.length) {
    chip.textContent = 'Can call any API';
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
  updateAuthVisibility();
  updateLoginSummary();
  if (state.server.passwordRequired && !state.password) openPasswordModal();
}

function updateAuthVisibility() {
  const auth = checkedValue('auth');
  const teamToken = state.server.teamTokenAvailable && auth !== 'none';
  const usingTeamToken = teamToken && $('#useTeamToken').checked;
  $('#keyParamField').hidden = auth !== 'query';
  $('#teamTokenRow').hidden = !teamToken;
  $('#tokenField').hidden = auth === 'none' || usingTeamToken;
}

/* -------------------------------------------------------------- sending rows */
function buildSpec(record, cfg) {
  const spec = { method: cfg.method, url: fillText(cfg.url, record, true), headers: cfg.extraHeaders, auth: cfg.auth, timeoutMs: cfg.timeoutMs };
  if (cfg.bodyAllowed) {
    if (cfg.wholeColumn) {
      const cell = has(record, cfg.wholeColumn) ? String(record[cfg.wholeColumn]).trim() : '';
      try { spec.body = JSON.parse(cell); } catch {
        spec.badBody = `The "${cfg.wholeColumn}" cell is not valid JSON, so nothing was sent for this row.`;
      }
    } else if (cfg.template !== undefined) spec.body = fillValue(cfg.template, record, cfg.coerce);
  } else if (!HAS_PLACEHOLDER.test(cfg.url) && Object.keys(record).length) {
    spec.query = record;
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
  if (data && data.code) {
    const err = new Error(data.error || `Proxy error ${res.status}`);
    err.fatal = true;
    throw err;
  }
  if (!res.ok || !data) throw new Error(`The server did not answer properly (HTTP ${res.status}).`);
  return data;
}

const getPath = (obj, path) => path.split('.').reduce((o, k) => (o === null || o === undefined ? undefined : o[k]), obj);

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

function findFailures(json) {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return '';
  const scopes = [json, json.data, json.response, json.result].filter((x) => x && typeof x === 'object' && !Array.isArray(x));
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

/** Decide pass or fail. Returns '' for a pass, otherwise the reason. */
function evaluate(response, cfg) {
  const code = response.status;
  if (!cfg.expected.includes(code)) {
    const why = reasonFrom(response.body);
    const label = code >= 500 ? `Server error ${code}` : code >= 400 ? `Error ${code}` : `Unexpected status ${code}`;
    return why ? `${label}: ${why}` : `${label} (a pass needs ${cfg.expected.join(' or ')}).`;
  }
  if (cfg.checkBody) {
    let json = null;
    try { json = JSON.parse(response.body); } catch { /* not JSON */ }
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

async function runRow(record, cfg, signal) {
  const spec = buildSpec(record, cfg);
  const result = { state: 'done', pass: false, status: null, latency: 0, attempts: 0, error: '', request: null, response: null };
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
        state.controller.abort(); // every later row would fail the same way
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

/* ----------------------------------------------------------------- the run */
function clearRunView() {
  if (state.running) return;
  state.results = [];
  state.progress.clear();
  state.runOrder = [];
  state.startedAt = 0;
  state.endedAt = 0;
  state.fatal = null;
  state.halted = '';
  state.selected = null;
  state.single = null;
  renderRun();
}

/** Check every turned-on API before a run. Opens the first one with a problem and returns false. */
function readyToRun(active) {
  if (!active.length) { toast('Turn on at least one API (the tick box next to its number).', 'error'); return false; }
  for (const step of active) {
    const problem = stepProblem(step);
    if (problem) {
      if (!step.open) { step.open = true; renderSteps(); }
      $(`.seq-step[data-id="${step.id}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      toast(`${nameOf(step)}: ${problem}`, 'error');
      return false;
    }
  }
  if (state.server.passwordRequired && !state.password) { openPasswordModal(); return false; }
  const noLogin = active.filter((s) => { const a = authFor(s); return a.mode !== 'none' && !a.token && !a.useTeamToken; });
  if (noLogin.length) toast(`No token entered for ${noLogin.map(nameOf).join(', ')}. Those requests go out without a login.`, 'warn');
  return true;
}

/**
 * Run ONE API now, on its own rows, whenever you choose (the Run button on its card).
 * Its earlier results are replaced; results of the other APIs are kept.
 */
async function runOne(step) {
  if (state.running) return;
  if (!readyToRun([step])) return;
  const cfg = configOf(step);
  const rows = rowsOf(step);
  state.results = state.results.filter((r) => r.stepId !== step.id);
  const p = { state: 'running', total: rows.length, done: 0, passed: 0, failed: 0, startedAt: performance.now(), endedAt: 0, waitUntil: 0, waitTotal: 0 };
  state.progress.set(step.id, p);
  if (!state.runOrder.includes(step.id)) {
    state.runOrder = state.steps.filter((s) => s.id === step.id || state.runOrder.includes(s.id)).map((s) => s.id);
  }
  state.single = { id: step.id };
  state.fatal = null;
  state.halted = '';
  state.selected = null;
  state.running = true;
  state.controller = new AbortController();
  const { signal } = state.controller;
  state.startedAt = performance.now();
  state.endedAt = 0;
  setEditorLocked(true);
  const ticker = setInterval(tick, 250);
  renderRun();

  await runStep(step, cfg, rows, p, signal);

  p.endedAt = performance.now();
  p.state = signal.aborted ? 'stopped' : 'done';
  state.results.forEach((r) => { if (r.state === 'running' || r.state === 'queued') r.state = 'cancelled'; });
  clearInterval(ticker);
  state.running = false;
  state.endedAt = performance.now();
  setEditorLocked(false);
  renderRun();
  if (state.fatal) toast(state.fatal, 'error');
  else if (p.state === 'stopped') toast(`Stopped "${nameOf(step)}" after ${p.done} of ${p.total} rows.`, 'warn');
  else toast(`"${nameOf(step)}" done: ${p.passed} passed, ${p.failed} failed.`, p.failed ? 'warn' : '');
}

async function runAll() {
  if (state.running) return;
  const active = state.steps.filter((s) => s.enabled);
  if (!readyToRun(active)) return;

  // Freeze each step's settings at the start so edits made later cannot change a running sequence.
  const plan = active.map((step) => ({ step, cfg: configOf(step), rows: rowsOf(step), waitMs: waitMsOf(step) }));

  state.results = [];
  state.progress.clear();
  state.steps.forEach((s) => {
    state.progress.set(s.id, { state: s.enabled ? 'queued' : 'off', total: s.enabled ? rowsOf(s).length : 0, done: 0, passed: 0, failed: 0, startedAt: 0, endedAt: 0, waitUntil: 0, waitTotal: 0 });
  });
  state.runOrder = plan.map((p) => p.step.id);
  state.single = null;
  state.running = true;
  state.fatal = null;
  state.halted = '';
  state.selected = null;
  state.controller = new AbortController();
  state.startedAt = performance.now();
  state.endedAt = 0;
  const { signal } = state.controller;
  setEditorLocked(true);
  const ticker = setInterval(tick, 250);
  renderRun();

  for (let k = 0; k < plan.length && !signal.aborted; k++) {
    const { step, cfg, rows, waitMs } = plan[k];
    const p = state.progress.get(step.id);
    p.state = 'running';
    p.startedAt = performance.now();
    renderRun();
    await runStep(step, cfg, rows, p, signal);
    p.endedAt = performance.now();
    p.state = signal.aborted ? 'stopped' : 'done';
    renderRun();
    if (signal.aborted) break;

    if (p.failed && $('#stopOnFail').checked && k < plan.length - 1) {
      state.halted = `Stopped after "${nameOf(step)}" because ${p.failed} ${p.failed === 1 ? 'row' : 'rows'} failed.`;
      break;
    }
    if (k < plan.length - 1 && waitMs > 0) {
      p.waitTotal = waitMs;
      p.waitUntil = Date.now() + waitMs;
      renderRun();
      await waitBetween(p, signal);
      p.waitUntil = 0;
      renderRun();
    }
  }

  for (const [id, p] of state.progress) {
    if (p.state === 'queued') p.state = state.fatal || signal.aborted || state.halted ? 'notrun' : 'queued';
    if (p.state === 'running') p.state = 'stopped';
    if (p.waitUntil) p.waitUntil = 0;
    state.progress.set(id, p);
  }
  state.results.forEach((r) => { if (r.state === 'running' || r.state === 'queued') r.state = 'cancelled'; });
  clearInterval(ticker);
  state.running = false;
  state.skipWait = null;
  state.endedAt = performance.now();
  setEditorLocked(false);
  renderRun();
  if (state.fatal) toast(state.fatal, 'error');
  else if (state.halted) toast(state.halted, 'warn');
  else if (!signal.aborted) {
    const passed = state.results.filter((r) => r.state === 'done' && r.pass).length;
    toast(`Sequence finished. ${passed} of ${state.results.length} rows passed.`);
  }
}

/** Send one step's rows, one at a time (or several at once if set), with its delay between rows. */
async function runStep(step, cfg, rows, p, signal) {
  const doRow = async ({ row, record }) => {
    const entry = { stepId: step.id, stepName: nameOf(step), row, record, state: 'running' };
    const index = state.results.push(entry) - 1;
    scheduleRender();
    const out = await runRow(record, cfg, signal);
    state.results[index] = { ...entry, ...out };
    if (out.state === 'done') {
      p.done++;
      if (out.pass) p.passed++; else p.failed++;
    }
    scheduleRender();
  };
  const queue = [...rows];
  const lanes = Math.min(cfg.concurrency, queue.length);
  const worker = async () => {
    while (!signal.aborted) {
      const item = queue.shift();
      if (!item) break;
      await doRow(item);
      if (queue.length && cfg.delay) await sleep(cfg.delay, signal);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, lanes) }, worker));
}

/**
 * Wait until p.waitUntil, or until Stop or Skip wait is pressed. Checks the clock in short
 * steps, so a browser that slows timers in a background tab only makes it a little late.
 */
function waitBetween(p, signal) {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => { if (done) return; done = true; state.skipWait = null; resolve(); };
    state.skipWait = finish;
    signal.addEventListener('abort', finish, { once: true });
    const check = () => {
      if (done) return;
      const left = p.waitUntil - Date.now();
      if (left <= 0) return finish();
      setTimeout(check, Math.min(500, left));
    };
    check();
    updateButtons();
  });
}

/* ---------------------------------------------------------------- rendering */
let renderTimer = null;
function scheduleRender() {
  if (renderTimer) return;
  renderTimer = setTimeout(() => { renderTimer = null; renderRun(); }, 120);
}

function renderRun() {
  if (renderTimer) { clearTimeout(renderTimer); renderTimer = null; }
  renderTrack();
  renderStats();
  renderTable();
  updateButtons();
}

function tick() {
  updateElapsed();
  // Only the countdowns change between renders.
  $$('#track [data-countdown]').forEach((el) => {
    const p = state.progress.get(Number(el.dataset.countdown));
    if (!p || !p.waitUntil) return;
    const left = p.waitUntil - Date.now();
    el.textContent = fmtClock(left);
    const bar = el.closest('.trk-wait')?.querySelector('.trk-wait-bar i');
    if (bar && p.waitTotal) bar.style.width = `${Math.min(100, 100 - (left / p.waitTotal) * 100).toFixed(1)}%`;
  });
}

function updateElapsed() {
  if (!state.startedAt) { $('#stElapsed').textContent = '–'; return; }
  const ms = (state.endedAt || performance.now()) - state.startedAt;
  $('#stElapsed').textContent = ms >= 60000 ? fmtDuration(ms) : `${(ms / 1000).toFixed(1)} s`;
}

function stepStatusText(step, p) {
  if (!p) {
    if (!step.enabled) return 'Turned off, will be skipped';
    const n = rowsOf(step).length;
    return dataOf(step).columns.length ? `${n} ${n === 1 ? 'row' : 'rows'} to send` : 'One call';
  }
  const rowsWord = (n) => `${n} ${n === 1 ? 'row' : 'rows'}`;
  switch (p.state) {
    case 'off': return 'Turned off, skipped';
    case 'queued': return `${rowsWord(p.total)}, waiting its turn`;
    case 'running': return `Sending ${p.done} of ${p.total}…`;
    case 'done': { const ms = p.endedAt - p.startedAt; return `${p.passed} passed, ${p.failed} failed · ${ms < 60000 ? fmtMs(ms) : fmtDuration(ms)}`; }
    case 'stopped': return `Stopped after ${p.done} of ${p.total}`;
    case 'notrun': return 'Not run';
    default: return '';
  }
}

function renderTrack() {
  const track = $('#track');
  const steps = state.steps;
  const enabled = steps.filter((s) => s.enabled);
  track.innerHTML = steps.map((step, i) => {
    const p = state.progress.get(step.id);
    const st = p ? p.state : step.enabled ? 'plan' : 'off';
    const outcome = st === 'done' ? (p.failed ? (p.passed ? 'mixed' : 'fail') : 'pass') : st;
    const pct = p && p.total ? Math.round((p.done / p.total) * 100) : 0;
    let host = '';
    try { const u = new URL(step.url); host = u.host + decodeURI(u.pathname); } catch { host = step.url || 'no address yet'; }
    const dot = outcome === 'pass' ? '✓' : outcome === 'fail' ? '✕' : i + 1;
    let html = `<li class="trk trk-${outcome}" data-step="${step.id}">
      <span class="trk-dot" aria-hidden="true">${dot}</span>
      <div class="trk-main">
        <div class="trk-title"><b>${escapeHtml(nameOf(step))}</b><span class="mono">${escapeHtml(step.method)} ${escapeHtml(host)}</span></div>
        <div class="trk-bar"><i style="width:${st === 'done' ? 100 : pct}%"></i></div>
        <small>${escapeHtml(stepStatusText(step, p))}</small>
      </div>
    </li>`;
    // The wait after this step, shown only between two steps that both run.
    const next = enabled.indexOf(step) >= 0 ? enabled[enabled.indexOf(step) + 1] : undefined;
    if (step.enabled && next) {
      const ms = waitMsOf(step);
      const waiting = p && p.waitUntil;
      const label = waiting
        ? `Next API in <b class="mono" data-countdown="${step.id}">${fmtClock(p.waitUntil - Date.now())}</b>`
        : ms ? `Wait ${fmtDuration(ms)}` : 'No wait';
      const width = waiting && p.waitTotal ? Math.min(100, 100 - ((p.waitUntil - Date.now()) / p.waitTotal) * 100) : 0;
      html += `<li class="trk-wait${waiting ? ' on' : ''}${ms ? '' : ' none'}" aria-label="${waiting ? 'Waiting before the next API' : 'Wait'}">
        <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="13" r="8"/><path d="M12 9v4l2.5 2.5M9 2h6"/></svg>
        <span>${label}</span>
        ${waiting ? `<span class="trk-wait-bar"><i style="width:${width.toFixed(1)}%"></i></span>` : ''}
      </li>`;
    }
    return html;
  }).join('');
}

function renderStats() {
  const done = state.results.filter((r) => r.state === 'done');
  const passed = done.filter((r) => r.pass).length;
  const failed = done.length - passed;
  $('#stPassed').textContent = passed;
  $('#stFailed').textContent = failed;
  const finishedSteps = state.runOrder.filter((id) => state.progress.get(id)?.state === 'done').length;
  $('#stSteps').textContent = state.runOrder.length ? `${finishedSteps} / ${state.runOrder.length}` : '–';
  updateElapsed();

  const inView = state.results.filter((r) => state.stepFilter === 'all' || String(r.stepId) === state.stepFilter);
  const viewDone = inView.filter((r) => r.state === 'done');
  $('#cntAll').textContent = inView.length;
  $('#cntPass').textContent = viewDone.filter((r) => r.pass).length;
  $('#cntFail').textContent = viewDone.filter((r) => !r.pass).length;

  let text;
  const active = state.steps.filter((s) => s.enabled);
  const single = state.single && stepById(state.single.id);
  if (single && !state.fatal) {
    const sp = state.progress.get(single.id);
    if (state.running) text = `Running "${nameOf(single)}" on its own.`;
    else if (sp && sp.state === 'stopped') text = `Stopped "${nameOf(single)}" after ${sp.done} of ${sp.total} rows.`;
    else if (sp) text = `Ran "${nameOf(single)}" on its own: ${sp.passed} passed, ${sp.failed} failed. Press Run on another API, or Run all for the whole sequence.`;
  }
  if (text) { /* set above */ } else if (state.running) {
    const current = state.runOrder.map((id) => [id, state.progress.get(id)]).find(([, p]) => p.state === 'running' || p.waitUntil);
    if (current && current[1].waitUntil) {
      const nextId = state.runOrder[state.runOrder.indexOf(current[0]) + 1];
      text = `Waiting, then "${nameOf(stepById(nextId))}" starts by itself.`;
    } else if (current) {
      const n = state.runOrder.indexOf(current[0]) + 1;
      text = `Running API ${n} of ${state.runOrder.length}: "${nameOf(stepById(current[0]))}".`;
    } else text = 'Running…';
  } else if (state.fatal) text = `Stopped: ${state.fatal}`;
  else if (state.halted) text = state.halted;
  else if (state.runOrder.length) {
    const ran = state.runOrder.filter((id) => state.progress.get(id)?.state === 'done').length;
    text = ran < state.runOrder.length
      ? `Stopped after ${ran} of ${state.runOrder.length} APIs.`
      : `Finished all ${ran} APIs. ${passed} rows passed and ${failed} failed.`;
  } else if (!active.length) text = 'Turn on at least one API to run.';
  else {
    const rows = active.reduce((n, s) => n + rowsOf(s).length, 0);
    const waits = active.slice(0, -1).reduce((n, s) => n + waitMsOf(s), 0);
    text = `${active.length} ${active.length === 1 ? 'API' : 'APIs'} and ${rows} ${rows === 1 ? 'request' : 'requests'} ready.` +
      (waits ? ` Waiting time between them: ${fmtDuration(waits)}.` : '') + ' Press Run all.';
  }
  $('#summary').textContent = text;
}

function updateButtons() {
  const anyDone = state.results.some((r) => r.state === 'done');
  const waiting = state.running && [...state.progress.values()].some((p) => p.waitUntil);
  $('#btnRun').disabled = state.running;
  $('#btnRun').textContent = state.running ? 'Running…' : 'Run all';
  $$('#steps [data-act="runone"]').forEach((b) => { b.disabled = state.running; });
  $('#btnStop').disabled = !state.running;
  $('#btnSkip').disabled = !waiting;
  $('#btnExport').disabled = !anyDone;
}

function renderTable() {
  const tbody = $('#resultsBody');
  const order = new Map(state.steps.map((s, i) => [s.id, i]));
  const rows = state.results
    .map((r, index) => ({ r, index }))
    .filter(({ r }) => state.stepFilter === 'all' || String(r.stepId) === state.stepFilter)
    .filter(({ r }) => state.filter === 'all' || (r.state === 'done' && (state.filter === 'pass' ? r.pass : !r.pass)));
  const shown = rows.slice(0, MAX_TABLE_ROWS);
  const maxLatency = Math.max(1, ...shown.filter(({ r }) => r.state === 'done').map(({ r }) => r.latency));

  tbody.innerHTML = shown.map(({ r, index }) => {
    const done = r.state === 'done';
    const pill = done
      ? `<span class="pill ${r.pass ? 'pass' : 'fail'}"><i></i>${r.pass ? 'Passed' : 'Failed'}</span>`
      : `<span class="pill ${r.state}"><i></i>${{ queued: 'Waiting', running: 'Sending', cancelled: 'Stopped' }[r.state]}</span>`;
    const http = done ? (r.status ?? 'No reply') : '–';
    const time = done
      ? `<div class="lat"><span class="lat-bar"><b style="width:${Math.max(6, (r.latency / maxLatency) * 100).toFixed(0)}%"></b></span><span class="num">${fmtMs(r.latency)}</span></div>`
      : '–';
    const problem = r.error ? (r.attempts > 1 ? `${r.error} (tried ${r.attempts} times)` : r.error) : '';
    const n = order.has(r.stepId) ? order.get(r.stepId) + 1 : '';
    return `<tr data-index="${index}" tabindex="0"${index === state.selected ? ' class="selected"' : ''}>
      <td class="seq-api-cell" title="${escapeHtml(r.stepName)}"><span class="seq-api-n">${n}</span>${escapeHtml(r.stepName)}</td>
      <td class="num">${r.row}</td><td>${pill}</td><td class="num">${escapeHtml(http)}</td><td>${time}</td>
      <td class="error-cell" title="${escapeHtml(problem)}">${escapeHtml(problem)}</td></tr>`;
  }).join('');

  $('#emptyResults').hidden = rows.length > 0;
  $('#emptyResults').textContent = !state.results.length ? 'Nothing sent yet.' : state.filter === 'fail' ? 'No failed rows here.' : state.filter === 'pass' ? 'No passed rows here.' : 'No rows for this API.';
  const note = $('#capNote');
  note.hidden = rows.length <= MAX_TABLE_ROWS;
  note.textContent = `Showing the first ${MAX_TABLE_ROWS} of ${rows.length} rows. Use the filters, or download the results for everything.`;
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

function drawerHtml(r) {
  const out = [];
  if (r.state !== 'done') out.push(`<p class="muted" style="margin-top:18px">This row is ${r.state === 'cancelled' ? 'stopped' : r.state}. Details appear when it finishes.</p>`);
  if (r.error) out.push(`<div class="callout"><strong>What went wrong</strong><br>${escapeHtml(r.error)}</div>`);
  if (r.request) {
    out.push(`<h3>What was sent <button class="btn quiet small" type="button" data-copy="curl">Copy as cURL</button></h3>`);
    out.push(`<p class="reqline"><span class="method">${escapeHtml(r.request.method)}</span><code>${escapeHtml(r.request.url)}</code></p>`);
    if (r.request.body !== null && r.request.body !== undefined) out.push('<h4>Payload</h4>' + codeBlock(JSON.stringify(r.request.body, null, 2), true));
    out.push('<h4>Headers</h4>' + codeBlock(JSON.stringify(r.request.headers, null, 2), true));
  } else if (r.state === 'done') out.push('<h3>What was sent</h3><p class="muted">Nothing was sent for this row.</p>');
  if (r.response) {
    const body = prettyJson(r.response.body);
    out.push(`<h3>What came back <button class="btn quiet small" type="button" data-copy="response">Copy body</button></h3>`);
    out.push(`<p><strong class="mono">${r.response.status}</strong> ${escapeHtml(r.response.statusText || '')}</p>`);
    out.push('<h4>Body</h4>' + (body.text ? codeBlock(body.text, body.json) : '<p class="muted">The response body is empty.</p>'));
    out.push('<h4>Headers</h4>' + codeBlock(JSON.stringify(r.response.headers, null, 2), true));
    if (r.response.truncated) out.push('<p class="hint">The body was long, so only the first part is shown.</p>');
  } else if (r.state === 'done') out.push('<h3>What came back</h3><p class="muted">No response came back.</p>');
  return out.join('');
}

function openDrawer(index) {
  const r = state.results[index];
  if (!r) return;
  state.selected = index;
  $('#drawerTitle').textContent = `${r.stepName} · Row ${r.row}`;
  $('#drawerMeta').innerHTML = r.state === 'done'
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
}

function closeDrawer() {
  if (!$('#drawer').classList.contains('open')) return;
  $('#drawer').classList.remove('open');
  $('#drawer').setAttribute('aria-hidden', 'true');
  $('#scrim').classList.remove('open');
  state.selected = null;
  renderTable();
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
function download(name, text, type) {
  const blob = new Blob([text], { type });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

function exportCsv() {
  const order = new Map(state.steps.map((s, i) => [s.id, i + 1]));
  const header = ['api_order', 'api_name', 'row', 'method', 'url', 'payload', 'http_status', 'result', 'latency_ms', 'attempts', 'error'];
  const lines = [header.join(',')];
  state.results.filter((r) => r.state === 'done').forEach((r) => {
    const sent = r.request && r.request.body !== null && r.request.body !== undefined ? r.request.body : r.record;
    lines.push([order.get(r.stepId) ?? '', r.stepName, r.row, r.request?.method ?? '', r.request?.url ?? '', JSON.stringify(sent),
      r.status ?? '', r.pass ? 'PASS' : 'FAIL', r.latency, r.attempts, r.error].map(csvCell).join(','));
  });
  download('sequence-results.csv', lines.join('\r\n') + '\r\n', 'text/csv;charset=utf-8');
}

function saveSequenceFile() {
  saveNow();
  const data = { app: 'apiorbit-sequence', version: 1, savedAt: new Date().toISOString(), stopOnFail: $('#stopOnFail').checked, steps: serializeSteps(true, false) };
  download('sequence.json', JSON.stringify(data, null, 2), 'application/json');
  toast('Saved. Tokens are not included in the file.');
}

async function openSequenceFile(file) {
  if (!file) return;
  if (file.size > 20 * 1024 * 1024) return toast('That file is too large.', 'error');
  let data;
  try { data = JSON.parse(await file.text()); } catch { return toast('That file is not a sequence saved from APIOrbit.', 'error'); }
  const steps = Array.isArray(data) ? data : data && Array.isArray(data.steps) ? data.steps : null;
  if (!steps || !steps.length) return toast('That file has no APIs in it.', 'error');
  if (hasAnyWork()) {
    let ok = true;
    try { ok = window.confirm('Replace the current APIs with the ones in this file?'); } catch { /* no dialogs */ }
    if (!ok) return;
  }
  state.steps = [];
  state.parsed.clear();
  steps.forEach((raw) => state.steps.push(cleanStep(raw)));
  if (data && typeof data.stopOnFail === 'boolean') $('#stopOnFail').checked = data.stopOnFail;
  clearRunView();
  renderSteps();
  saveNow();
  toast(`Opened ${state.steps.length} ${state.steps.length === 1 ? 'API' : 'APIs'}. Add tokens if they need their own.`);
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

const hasAnyWork = () => state.results.length || state.steps.some((s) => s.url.trim() || s.csv.trim() || s.payload.trim());

function newSequence() {
  if (state.running) return toast('Stop the sequence first, then start a new one.', 'warn');
  if (hasAnyWork()) {
    let ok = true;
    try { ok = window.confirm('Start a new sequence? This clears every API, its data and the results.'); } catch { /* no dialogs */ }
    if (!ok) return;
  }
  closeDrawer();
  state.steps = [];
  state.parsed.clear();
  state.steps.push(newStep({ name: 'API 1' }));
  state.steps.push(newStep({ name: 'API 2', open: false }));
  $('#stopOnFail').checked = false;
  clearRunView();
  renderSteps();
  saveNow();
  window.scrollTo({ top: 0, behavior: 'smooth' });
  toast('Ready for a new sequence.');
}

/* ------------------------------------------------- shared login: open/close */
const LOGIN_OPEN_KEY = 'apiorbit.sequence.loginOpen';

/** One line describing the shared login, shown in its header while the card is closed. */
function loginSummary() {
  const mode = checkedValue('auth');
  if (mode === 'none') return 'No login';
  if (state.server.teamTokenAvailable && $('#useTeamToken').checked) return 'Shared team token';
  const has = $('#token').value.trim() ? 'token entered' : 'no token yet';
  return mode === 'query' ? `API key in the URL (${$('#keyParam').value.trim() || 'api_key'}) · ${has}` : `Bearer token · ${has}`;
}

function setLoginOpen(open, remember = true) {
  $('#loginCard').classList.toggle('open', open);
  $('#loginBody').hidden = !open;
  $('#btnLoginToggle').setAttribute('aria-expanded', String(open));
  updateLoginSummary();
  if (remember) local.set(LOGIN_OPEN_KEY, open ? '1' : '0');
}

function updateLoginSummary() {
  const sum = $('#loginSum');
  const open = $('#loginCard').classList.contains('open');
  sum.hidden = open;
  sum.textContent = loginSummary();
  sum.classList.toggle('warn', /no token yet/.test(sum.textContent));
  $('#loginCard .seq-login-title p').hidden = !open;
}

/* ------------------------------------------------------------------- wiring */
function init() {
  applyTheme(local.get('apiorbit.theme') || (window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'));
  loadSaved();
  nextId = Math.max(nextId, ...state.steps.map((s) => s.id + 1));
  $('#token').value = session.get('bat.token') || state.savedSharedToken || '';
  if ($('#token').value && !session.get('bat.token')) session.set('bat.token', $('#token').value); // other pages use it too

  // Shared login
  $('#app').addEventListener('change', (e) => {
    if (e.target.name === 'auth' || e.target.id === 'useTeamToken' || e.target.id === 'stopOnFail') {
      updateAuthVisibility();
      updateLoginSummary();
      state.steps.forEach(refreshStep);
      saveSoon();
    }
  });
  $('#keyParam').addEventListener('input', () => { saveSoon(); updateLoginSummary(); });
  $('#token').addEventListener('input', (e) => { session.set('bat.token', e.target.value); updateLoginSummary(); saveSoon(); });
  // Turning "Remember on this computer" on or off re-saves, adding or removing the tokens from the saved record.
  $$('input[data-remember]').forEach((box) => box.addEventListener('change', () => setTimeout(saveNow, 0)));
  $('#btnLoginToggle').addEventListener('click', () => setLoginOpen(!$('#loginCard').classList.contains('open')));
  $('.seq-login-head').addEventListener('click', (e) => {
    // Clicking anywhere on a closed card's header opens it.
    if (!$('#loginCard').classList.contains('open') && !e.target.closest('#btnLoginToggle')) setLoginOpen(true);
  });
  setLoginOpen(local.get(LOGIN_OPEN_KEY) !== '0', false);
  $('#tokenToggle').addEventListener('click', (e) => {
    const show = $('#token').type === 'password';
    $('#token').type = show ? 'text' : 'password';
    e.currentTarget.textContent = show ? 'Hide' : 'Show';
    e.currentTarget.setAttribute('aria-pressed', String(show));
  });

  // Step editor
  const steps = $('#steps');
  steps.addEventListener('input', onStepInput);
  steps.addEventListener('change', (e) => { if (e.target.dataset.f === 'file') onStepFile(e); else if (e.target.tagName === 'SELECT' || e.target.type === 'checkbox') onStepInput(e); });
  steps.addEventListener('click', onStepClick);
  steps.addEventListener('focusin', (e) => {
    const f = e.target.dataset.f;
    const id = Number(e.target.closest('[data-id]')?.dataset.id);
    if (id && (f === 'url' || f === 'payload')) lastField.set(id, f);
  });
  $('#btnAddStep').addEventListener('click', () => {
    const last = state.steps[state.steps.length - 1];
    const step = newStep({ method: last ? last.method : 'POST' });
    state.steps.push(step);
    clearRunView();
    renderSteps();
    saveSoon();
    const el = $(`.seq-step[data-id="${step.id}"]`);
    el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    $('[data-f="url"]', el)?.focus({ preventScroll: true });
  });
  $('#btnSaveSeq').addEventListener('click', saveSequenceFile);
  $('#loadSeqInput').addEventListener('change', async (e) => { const f = e.target.files[0]; e.target.value = ''; await openSequenceFile(f); });

  // Run
  $('#btnRun').addEventListener('click', runAll);
  $('#btnStop').addEventListener('click', () => state.controller?.abort());
  $('#btnSkip').addEventListener('click', () => state.skipWait?.());
  $('#btnExport').addEventListener('click', exportCsv);
  $('#filters').addEventListener('change', () => { state.filter = checkedValue('filter'); renderStats(); renderTable(); });
  $('#stepFilter').addEventListener('change', (e) => { state.stepFilter = e.target.value; renderStats(); renderTable(); });
  $('#track').addEventListener('click', (e) => {
    const li = e.target.closest('[data-step]');
    if (!li || !state.results.length) return;
    state.stepFilter = li.dataset.step;
    $('#stepFilter').value = state.stepFilter;
    renderStats(); renderTable();
  });
  $('#resultsBody').addEventListener('click', (e) => { const tr = e.target.closest('tr[data-index]'); if (tr) openDrawer(Number(tr.dataset.index)); });
  $('#resultsBody').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { const tr = e.target.closest('tr[data-index]'); if (tr) openDrawer(Number(tr.dataset.index)); }
  });
  $('#drawerClose').addEventListener('click', closeDrawer);
  $('#scrim').addEventListener('click', closeDrawer);
  $('#drawerBody').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-copy]');
    const r = state.results[state.selected];
    if (!btn || !r) return;
    if (btn.dataset.copy === 'curl' && r.request) copyText(toCurl(r.request));
    if (btn.dataset.copy === 'response' && r.response) copyText(prettyJson(r.response.body).text);
  });

  // Header
  $('#btnNew').addEventListener('click', newSequence);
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
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !state.running) runAll();
  });
  window.addEventListener('beforeunload', (e) => {
    saveNow();
    if (state.running) { e.preventDefault(); e.returnValue = ''; } // closing the tab stops the sequence
  });

  updateAuthVisibility();
  renderSteps();
  renderRun();
  loadServerConfig();
}

// If anything in the setup fails (for example an older HTML file without a new button),
// still draw the APIs and check the server, instead of leaving a blank page on "Checking…".
try {
  init();
} catch (err) {
  console.error('APIOrbit setup problem:', err);
  try { renderSteps(); renderRun(); } catch (e) { console.error(e); }
  try { loadServerConfig(); } catch (e) { console.error(e); }
}