'use strict';
/**
 * POST /api/proxy
 *
 * Sends ONE request to the target API on behalf of the browser (so there are no
 * CORS problems) and returns what was sent plus what came back, with timing.
 * The browser drives the whole bulk run, one call per CSV row, which keeps every
 * serverless call short and avoids Vercel's function time limits.
 *
 * Safety:
 *  - Any API can be called. ALLOWED_HOSTS is an optional lock-down; when set, only those hosts work.
 *  - When hosted (not on your own computer), private/internal addresses are refused (SSRF protection).
 *  - Optional shared password (ACCESS_PASSWORD) is required if set.
 *  - Redirects are NOT followed, so a redirect cannot lead somewhere unchecked.
 *  - The token is never echoed back; it is masked as *** in URLs, headers and bodies.
 */
const { allowedHosts, hostAllowed, passwordOk, send, privateAllowed, resolvesInsideNetwork } = require('./_lib');

const ALLOWED_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
const BLOCKED_HEADERS = new Set([
  'host', 'content-length', 'connection', 'transfer-encoding', 'upgrade',
  'proxy-authorization', 'te', 'trailer',
]);
const MAX_RESPONSE_CHARS = 200000; // bigger bodies are truncated before returning to the browser
const DEFAULT_TIMEOUT_MS = 10000;
const MAX_TIMEOUT_MS = 25000;

module.exports = async function handler(req, res) {
  // The page pings GET once as it opens, purely to wake this function up (fewer cold starts).
  if (req.method === 'GET') return send(res, 200, { ok: true });
  if (req.method !== 'POST') return send(res, 405, { error: 'Use POST.', code: 'METHOD' });
  if (!passwordOk(req)) {
    return send(res, 401, { error: 'Access password is missing or wrong.', code: 'AUTH' });
  }

  const patterns = allowedHosts(); // empty = any API may be called

  // --- Validate the request spec -------------------------------------------------
  let spec = req.body;
  if (typeof spec === 'string') {
    try { spec = JSON.parse(spec); } catch { spec = null; }
  }
  if (!spec || typeof spec !== 'object') {
    return send(res, 400, { error: 'Request body must be JSON.', code: 'BAD_SPEC' });
  }

  const method = String(spec.method || 'GET').toUpperCase();
  if (!ALLOWED_METHODS.has(method)) {
    return send(res, 400, { error: `Method ${method} is not supported.`, code: 'BAD_METHOD' });
  }

  let target;
  try {
    target = new URL(String(spec.url));
  } catch {
    return send(res, 400, { error: 'The URL is not valid. Include https://', code: 'BAD_URL' });
  }
  if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password) {
    return send(res, 400, { error: 'Only plain http(s) URLs without embedded credentials are allowed.', code: 'BAD_URL' });
  }
  if (patterns.length && !hostAllowed(target.hostname, patterns)) {
    return send(res, 403, {
      error: `Host "${target.hostname}" is not in ALLOWED_HOSTS. Ask an admin to add it.`,
      code: 'HOST_BLOCKED',
    });
  }
  if (!privateAllowed() && (await resolvesInsideNetwork(target.hostname))) {
    return send(res, 403, {
      error: `"${target.hostname}" is a private or internal address. A server that other people can reach will not call those. ` +
        'Run APIOrbit on your own computer, or set ALLOW_PRIVATE_HOSTS=1.',
      code: 'HOST_BLOCKED',
    });
  }

  // --- Build the outgoing request ------------------------------------------------
  for (const [k, v] of Object.entries(spec.query || {})) {
    target.searchParams.set(k, v === null || v === undefined ? '' : String(v));
  }
  const display = new URL(target); // copy used for echoing back (secret gets masked below)

  const headers = { accept: 'application/json, text/plain, */*', 'user-agent': 'apiorbit/1.0' };
  for (const [k, v] of Object.entries(spec.headers || {})) {
    if (!BLOCKED_HEADERS.has(k.toLowerCase())) headers[k.toLowerCase()] = String(v);
  }

  const auth = spec.auth || {};
  const secret = auth.useTeamToken ? process.env.API_TOKEN || '' : String(auth.token || '');
  if (secret && auth.mode === 'bearer') {
    headers.authorization = `Bearer ${secret}`;
  } else if (secret && auth.mode === 'query') {
    const param = String(auth.keyParam || 'api_key');
    target.searchParams.set(param, secret);
    display.searchParams.set(param, '***');
  }

  let body;
  if (spec.body !== undefined && spec.body !== null && method !== 'GET') {
    body = JSON.stringify(spec.body);
    if (!headers['content-type']) headers['content-type'] = 'application/json';
  }

  const mask = (text) => (secret ? String(text).split(secret).join('***') : String(text));
  const echoHeaders = { ...headers };
  if (echoHeaders.authorization) {
    echoHeaders.authorization = echoHeaders.authorization.startsWith('Bearer ') ? 'Bearer ***' : '***';
  }
  const echo = { method, url: display.toString(), headers: echoHeaders, body: spec.body ?? null };

  // --- Call the API ---------------------------------------------------------------
  const timeoutMs = Math.min(Math.max(Number(spec.timeoutMs) || DEFAULT_TIMEOUT_MS, 1000), MAX_TIMEOUT_MS);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const started = performance.now();
  const elapsed = () => Math.round((performance.now() - started) * 10) / 10;

  try {
    const upstream = await fetch(target, {
      method,
      headers,
      body,
      redirect: 'manual', // never follow: a redirect could leave the allowlist
      signal: controller.signal,
    });
    const text = await upstream.text();
    const durationMs = elapsed();

    const responseHeaders = {};
    upstream.headers.forEach((value, key) => {
      if (key !== 'set-cookie') responseHeaders[key] = mask(value);
    });
    const truncated = text.length > MAX_RESPONSE_CHARS;

    return send(res, 200, {
      request: echo,
      durationMs,
      networkError: null,
      response: {
        status: upstream.status,
        statusText: upstream.statusText,
        headers: responseHeaders,
        body: mask(truncated ? text.slice(0, MAX_RESPONSE_CHARS) : text),
        truncated,
      },
    });
  } catch (err) {
    const message =
      err.name === 'AbortError'
        ? `Timeout after ${timeoutMs} ms`
        : `${err.cause?.code || err.name}: ${err.cause?.message || err.message}`;
    return send(res, 200, { request: echo, durationMs: elapsed(), networkError: mask(message), response: null });
  } finally {
    clearTimeout(timer);
  }
};
