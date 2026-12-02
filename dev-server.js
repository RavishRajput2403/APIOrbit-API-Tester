'use strict';
/**
 * Local dev server: serves /public and mounts the same /api functions Vercel runs.
 *   npm run dev      ->  http://localhost:3000
 * Reads variables from a local .env file (copy .env.example). No dependencies.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');

// Minimal .env loader. On Vercel, environment variables come from project settings instead.
try {
  for (const line of fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
} catch { /* no .env file: fine */ }

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '127.0.0.1';
// Running only on this computer: calling private/internal addresses is fine.
if (['127.0.0.1', 'localhost', '::1'].includes(HOST)) process.env.APIORBIT_LOCAL = '1';
const PUBLIC_DIR = path.join(__dirname, 'public');
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
};
// Same policy as vercel.json, so problems show up locally first.
const CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; " +
  "font-src https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

const routes = {
  '/api/proxy': require('./api/proxy'),
  '/api/config': require('./api/config'),
};

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const handler = routes[url.pathname];

  if (handler) {
    // Emulate Vercel's automatic JSON body parsing.
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString('utf8');
    if (raw && (req.headers['content-type'] || '').includes('application/json')) {
      try { req.body = JSON.parse(raw); } catch { req.body = raw; }
    }
    try {
      return await handler(req, res);
    } catch (err) {
      console.error(err);
      res.statusCode = 500;
      return res.end(JSON.stringify({ error: 'Internal error' }));
    }
  }

  let rel;
  try { rel = decodeURIComponent(url.pathname); } catch { rel = '/'; }
  if (rel === '/') rel = '/index.html';
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) {
    res.statusCode = 403;
    return res.end('Forbidden');
  }
  fs.readFile(file, (err, data) => {
    if (err) {
      res.statusCode = 404;
      return res.end('Not found');
    }
    const type = TYPES[path.extname(file)] || 'application/octet-stream';
    res.setHeader('Content-Type', type);
    if (type.startsWith('text/html')) res.setHeader('Content-Security-Policy', CSP);
    res.end(data);
  });
}).listen(PORT, HOST, () => console.log(`APIOrbit running at http://${HOST === '127.0.0.1' ? 'localhost' : HOST}:${PORT}`));
