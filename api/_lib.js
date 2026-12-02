'use strict';
/**
 * Shared helpers for the serverless functions.
 * (Files starting with "_" inside /api are not deployed as endpoints on Vercel.)
 */
const crypto = require('crypto');
const dns = require('dns').promises;
const net = require('net');

/**
 * Hosts the proxy may call, from ALLOWED_HOSTS="api.example.com,*.example.org".
 * Forgiving: "https://api.example.com/v1" and "api.example.com:8080" both become "api.example.com".
 */
function allowedHosts() {
  return (process.env.ALLOWED_HOSTS || '')
    .split(',')
    .map((s) => s.trim().toLowerCase().replace(/^[a-z][a-z0-9+.-]*:\/\//, '').split(/[/?#]/)[0].replace(/:\d+$/, ''))
    .filter(Boolean);
}

/** Exact match, or "*.example.com" to allow any subdomain (not the bare domain). */
function hostAllowed(hostname, patterns = allowedHosts()) {
  const h = String(hostname).toLowerCase();
  return patterns.some((p) => (p.startsWith('*.') ? h.endsWith(p.slice(1)) : h === p));
}

/** Constant-time check of the shared team password (only enforced if ACCESS_PASSWORD is set). */
function passwordOk(req) {
  const required = process.env.ACCESS_PASSWORD;
  if (!required) return true;
  const given = String(req.headers['x-access-password'] || '');
  const digest = (s) => crypto.createHash('sha256').update(s).digest();
  return crypto.timingSafeEqual(digest(given), digest(required));
}

function send(res, status, obj, cache = 'no-store') {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', cache);
  res.end(JSON.stringify(obj));
}

/** Private/internal addresses are fine on your own computer (APIORBIT_LOCAL=1) or with ALLOW_PRIVATE_HOSTS=1. */
function privateAllowed() {
  return process.env.APIORBIT_LOCAL === '1' || /^(1|true|yes)$/i.test(process.env.ALLOW_PRIVATE_HOSTS || '');
}

function isInternalIp(addr) {
  let a = String(addr).toLowerCase().split('%')[0];
  const mapped = a.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) a = mapped[1];
  if (net.isIPv4(a)) {
    const [p, q] = a.split('.').map(Number);
    return p === 0 || p === 10 || p === 127 || p >= 224 ||
      (p === 100 && q >= 64 && q <= 127) || (p === 169 && q === 254) ||
      (p === 172 && q >= 16 && q <= 31) || (p === 192 && q === 168) || (p === 192 && q === 0) || (p === 198 && (q === 18 || q === 19));
  }
  if (net.isIPv6(a)) return a === '::' || a === '::1' || /^f[cd]/.test(a) || /^fe[89ab]/.test(a) || a.startsWith('ff');
  return true; // unparseable: treat as unsafe
}

const dnsCache = new Map(); // host -> { internal, until }. Lives as long as the warm server instance.

/** True if the host name is, or resolves to, a private/internal address. Answers are remembered for 60 s. */
async function resolvesInsideNetwork(hostname) {
  const h = hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(h)) return isInternalIp(h);
  const hit = dnsCache.get(h);
  if (hit && hit.until > Date.now()) return hit.internal;
  try {
    const list = await dns.lookup(h, { all: true });
    const internal = list.some((r) => isInternalIp(r.address));
    if (dnsCache.size > 500) dnsCache.clear();
    dnsCache.set(h, { internal, until: Date.now() + 60000 });
    return internal;
  } catch { return false; } // unknown host: the request itself reports it
}

module.exports = { allowedHosts, hostAllowed, passwordOk, send, privateAllowed, isInternalIp, resolvesInsideNetwork };
