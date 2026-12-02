#!/usr/bin/env python3
"""
APIOrbit: standalone Python server (no Node.js needed).

Serves the web page and provides the same /api/config and /api/proxy as the
Vercel version. Needs Python 3.8 or newer and nothing else (standard library only).

    python server.py                 ->  http://localhost:3000
    HOST=0.0.0.0 python server.py    ->  reachable from other computers (set ACCESS_PASSWORD first)

Settings come from environment variables or a .env file next to this script:
    ALLOWED_HOSTS     optional lock-down. If set, ONLY these hosts can be called. Leave it out to call any API.
    ALLOW_PRIVATE_HOSTS  optional. Set to 1 to let a network-hosted server call private/internal addresses.
    ACCESS_PASSWORD   recommended. Shared team password.
    API_TOKEN         optional. Token kept on the server ("Use the team token" in the UI).
    HOST / PORT       where to listen (default 127.0.0.1 and 3000).
"""
import hashlib
import hmac
import ipaddress
import json
import os
import re
import socket
import ssl
import time
from http import client as http_client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qsl, unquote, urlencode, urlsplit, urlunsplit

ROOT = Path(__file__).resolve().parent
PUBLIC = (ROOT / 'public').resolve()

ALLOWED_METHODS = {'GET', 'POST', 'PUT', 'PATCH', 'DELETE'}
BLOCKED_HEADERS = {'host', 'content-length', 'connection', 'transfer-encoding', 'upgrade',
                   'proxy-authorization', 'te', 'trailer'}
MAX_RESPONSE_CHARS = 200000      # longer bodies are cut before going to the browser
MAX_READ_BYTES = 2000000         # never read more than this from the target API
MAX_REQUEST_BYTES = 5000000      # largest request body accepted from the browser
DEFAULT_TIMEOUT_MS = 10000
MAX_TIMEOUT_MS = 25000

CONTENT_TYPES = {
    '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8', '.csv': 'text/csv; charset=utf-8',
    '.svg': 'image/svg+xml', '.json': 'application/json',
}
CSP = ("default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; "
       "font-src https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; "
       "frame-ancestors 'none'; base-uri 'none'; form-action 'self'")


# ----------------------------------------------------------------- settings
def load_env():
    """Minimal .env loader. Real environment variables win over the file."""
    try:
        text = (ROOT / '.env').read_text(encoding='utf-8-sig')
    except FileNotFoundError:
        return
    for line in text.splitlines():
        m = re.match(r'^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$', line)
        if m and m.group(1) not in os.environ:
            value = m.group(2)
            if len(value) >= 2 and value[0] == value[-1] and value[0] in '"\'':
                value = value[1:-1]
            os.environ[m.group(1)] = value


def allowed_hosts():
    """Host names from ALLOWED_HOSTS. Forgiving: 'https://api.example.com/v1' and 'api.example.com:8080' both become 'api.example.com'."""
    hosts = []
    for item in os.environ.get('ALLOWED_HOSTS', '').split(','):
        h = re.sub(r'^[a-z][a-z0-9+.-]*://', '', item.strip().lower())  # drop https://
        h = re.split(r'[/?#]', h)[0]                                     # drop any path
        h = re.sub(r':\d+$', '', h)                                      # drop :port
        if h:
            hosts.append(h)
    return hosts


def host_allowed(hostname, patterns):
    h = hostname.lower()
    return any(h.endswith(p[1:]) if p.startswith('*.') else h == p for p in patterns)


LOCAL_MODE = False  # set in main() when the server only listens on this computer


def private_allowed():
    """Private/internal addresses are fine on your own computer, or if ALLOW_PRIVATE_HOSTS=1."""
    return LOCAL_MODE or os.environ.get('ALLOW_PRIVATE_HOSTS', '').strip().lower() in ('1', 'true', 'yes')


def is_internal_ip(text):
    try:
        ip = ipaddress.ip_address(text.split('%')[0])
    except ValueError:
        return True  # unparseable: treat as unsafe
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped:
        ip = ip.ipv4_mapped
    return (ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_reserved
            or ip.is_multicast or ip.is_unspecified)


def points_inside_network(hostname, port):
    """True if the host name is, or resolves to, a private/internal address."""
    try:
        infos = socket.getaddrinfo(hostname, port or 443, type=socket.SOCK_STREAM)
    except socket.gaierror:
        return False  # unknown host: the request itself will report "could not find that host"
    return any(is_internal_ip(i[4][0]) for i in infos)


def password_ok(headers):
    """Constant-time check of the shared password (only enforced if ACCESS_PASSWORD is set)."""
    required = os.environ.get('ACCESS_PASSWORD', '')
    if not required:
        return True
    given = headers.get('x-access-password', '')
    digest = lambda s: hashlib.sha256(s.encode('utf-8')).digest()
    return hmac.compare_digest(digest(given), digest(required))


# -------------------------------------------------------------------- proxy
def to_text(v):
    if v is None:
        return ''
    if isinstance(v, bool):
        return 'true' if v else 'false'
    return str(v)


def describe_error(e, timeout_ms):
    if isinstance(e, (socket.timeout, TimeoutError)):
        return 'Timeout after %d ms' % timeout_ms
    if isinstance(e, ConnectionRefusedError):
        return 'ECONNREFUSED: connection refused'
    if isinstance(e, socket.gaierror):
        return 'ENOTFOUND: could not find that host name'
    if isinstance(e, ConnectionResetError):
        return 'ECONNRESET: connection reset by the server'
    if isinstance(e, ssl.SSLError):
        return 'SSL error: %s' % e
    return '%s: %s' % (type(e).__name__, e)


def refuse(status, message, code):
    return status, {'error': message, 'code': code}


def run_proxy(spec):
    """Send ONE request to the target API. Returns (http_status, json_object)."""
    patterns = allowed_hosts()  # empty = any API may be called
    if not isinstance(spec, dict):
        return refuse(400, 'Request body must be JSON.', 'BAD_SPEC')

    method = str(spec.get('method') or 'GET').upper()
    if method not in ALLOWED_METHODS:
        return refuse(400, 'Method %s is not supported.' % method, 'BAD_METHOD')

    try:
        parts = urlsplit(str(spec.get('url')))
        hostname, port = parts.hostname, parts.port
    except ValueError:
        return refuse(400, 'The URL is not valid. Include https://', 'BAD_URL')
    if parts.scheme not in ('http', 'https') or not hostname or parts.username or parts.password:
        return refuse(400, 'Only plain http(s) URLs without embedded credentials are allowed.', 'BAD_URL')
    if patterns and not host_allowed(hostname, patterns):
        return refuse(403, 'Host "%s" is not in ALLOWED_HOSTS. Ask an admin to add it.' % hostname, 'HOST_BLOCKED')
    if not private_allowed() and points_inside_network(hostname, port):
        return refuse(403, '"%s" is a private or internal address. A server that other people can reach will not call those. '
                           'Run APIOrbit on your own computer, or set ALLOW_PRIVATE_HOSTS=1.' % hostname, 'HOST_BLOCKED')

    # Query parameters (existing ones in the URL are kept, columns override same-named ones).
    params = dict(parse_qsl(parts.query, keep_blank_values=True))
    query = spec.get('query')
    if isinstance(query, dict):
        for k, v in query.items():
            params[str(k)] = to_text(v)
    display_params = dict(params)  # copy used for echoing back (the secret is masked in it)

    headers = {'accept': 'application/json, text/plain, */*', 'user-agent': 'apiorbit/1.0'}
    extra = spec.get('headers')
    if isinstance(extra, dict):
        for k, v in extra.items():
            if str(k).lower() not in BLOCKED_HEADERS:
                headers[str(k).lower()] = str(v)

    auth = spec.get('auth') if isinstance(spec.get('auth'), dict) else {}
    secret = os.environ.get('API_TOKEN', '') if auth.get('useTeamToken') else str(auth.get('token') or '')
    if secret and auth.get('mode') == 'bearer':
        headers['authorization'] = 'Bearer ' + secret
    elif secret and auth.get('mode') == 'query':
        name = str(auth.get('keyParam') or 'api_key')
        params[name] = secret
        display_params[name] = '***'

    body = None
    if spec.get('body') is not None and method != 'GET':
        body = json.dumps(spec['body'], ensure_ascii=False, separators=(',', ':')).encode('utf-8')
        headers.setdefault('content-type', 'application/json')

    def mask(text):
        return str(text).replace(secret, '***') if secret else str(text)

    echo_headers = dict(headers)
    if 'authorization' in echo_headers:
        echo_headers['authorization'] = 'Bearer ***' if echo_headers['authorization'].startswith('Bearer ') else '***'
    path = parts.path or '/'
    echo = {
        'method': method,
        'url': urlunsplit((parts.scheme, parts.netloc, path, urlencode(display_params, safe='*'), '')),
        'headers': echo_headers,
        'body': spec.get('body'),
    }

    try:
        timeout_ms = float(spec.get('timeoutMs') or DEFAULT_TIMEOUT_MS)
    except (TypeError, ValueError):
        timeout_ms = DEFAULT_TIMEOUT_MS
    timeout_ms = min(max(timeout_ms, 1000), MAX_TIMEOUT_MS)

    target = path + ('?' + urlencode(params, safe='*') if params else '')
    # http.client never follows redirects, so a redirect cannot leave the allowlist.
    if parts.scheme == 'https':
        conn = http_client.HTTPSConnection(hostname, port, timeout=timeout_ms / 1000, context=ssl.create_default_context())
    else:
        conn = http_client.HTTPConnection(hostname, port, timeout=timeout_ms / 1000)

    started = time.perf_counter()
    elapsed = lambda: round((time.perf_counter() - started) * 1000, 1)
    try:
        conn.request(method, target, body=body, headers=headers)
        resp = conn.getresponse()
        chunks, total = [], 0
        while True:  # read in pieces so the timeout covers the whole body, not just each read
            chunk = resp.read(65536)
            if not chunk:
                break
            chunks.append(chunk)
            total += len(chunk)
            if total > MAX_READ_BYTES:
                break
            if time.perf_counter() - started > timeout_ms / 1000:
                raise TimeoutError()
        text = b''.join(chunks).decode('utf-8', errors='replace')
        duration = elapsed()
        resp_headers = {k.lower(): mask(v) for k, v in resp.getheaders() if k.lower() != 'set-cookie'}
        truncated = len(text) > MAX_RESPONSE_CHARS
        return 200, {
            'request': echo,
            'durationMs': duration,
            'networkError': None,
            'response': {
                'status': resp.status,
                'statusText': resp.reason,
                'headers': resp_headers,
                'body': mask(text[:MAX_RESPONSE_CHARS] if truncated else text),
                'truncated': truncated,
            },
        }
    except Exception as e:  # network trouble is a result, not a crash
        return 200, {'request': echo, 'durationMs': elapsed(),
                     'networkError': mask(describe_error(e, timeout_ms)), 'response': None}
    finally:
        conn.close()


# ------------------------------------------------------------------- server
class Handler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'
    server_version = 'BulkApiTester'

    def log_message(self, fmt, *args):  # keep the console quiet
        pass

    def _send(self, status, body, content_type, cache='no-store', extra=None):
        self.send_response(status)
        self.send_header('Content-Type', content_type)
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', cache)
        self.send_header('X-Content-Type-Options', 'nosniff')
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)

    def _json(self, status, obj, cache='no-store'):
        self._send(status, json.dumps(obj).encode('utf-8'), 'application/json; charset=utf-8', cache=cache)

    def do_GET(self):
        path = unquote(urlsplit(self.path).path)
        if path == '/api/config':
            return self._json(200, {
                'passwordRequired': bool(os.environ.get('ACCESS_PASSWORD')),
                'teamTokenAvailable': bool(os.environ.get('API_TOKEN')),
                'allowedHosts': allowed_hosts(),
            }, cache='private, max-age=300')
        if path == '/api/proxy':
            return self._json(405, {'error': 'Use POST.', 'code': 'METHOD'})
        if path.startswith('/api/'):
            return self._json(404, {'error': 'Not found'})

        try:
            file = (PUBLIC / ('index.html' if path == '/' else path.lstrip('/'))).resolve()
            file.relative_to(PUBLIC)  # raises ValueError if it escapes the public folder
        except (ValueError, OSError):
            return self._send(404, b'Not found', 'text/plain; charset=utf-8')
        if not file.is_file():
            return self._send(404, b'Not found', 'text/plain; charset=utf-8')
        ctype = CONTENT_TYPES.get(file.suffix, 'application/octet-stream')
        if file.name == 'speculation-rules.json':
            ctype = 'application/speculationrules+json'
        extra = None
        if ctype.startswith('text/html'):
            # Speculation-Rules lets Chrome/Edge load the other pages in the background, so switching is instant.
            extra = {'Content-Security-Policy': CSP, 'Speculation-Rules': '"/speculation-rules.json"'}
        self._send(200, file.read_bytes(), ctype, cache='no-cache', extra=extra)

    def do_POST(self):
        try:  # always read the body first so a kept-alive connection stays in sync
            length = int(self.headers.get('Content-Length') or 0)
        except ValueError:
            length = 0
        if length > MAX_REQUEST_BYTES:
            return self._json(413, {'error': 'Request is too large.', 'code': 'BAD_SPEC'})
        raw = self.rfile.read(length) if length else b''

        if urlsplit(self.path).path != '/api/proxy':
            return self._json(404, {'error': 'Not found'})
        if not password_ok(self.headers):
            return self._json(401, {'error': 'Access password is missing or wrong.', 'code': 'AUTH'})
        try:
            spec = json.loads(raw.decode('utf-8'))
        except (ValueError, UnicodeDecodeError):
            spec = None
        status, obj = run_proxy(spec)
        self._json(status, obj)


def main():
    load_env()
    host = os.environ.get('HOST', '127.0.0.1')
    port = int(os.environ.get('PORT', '3000'))
    global LOCAL_MODE
    LOCAL_MODE = host in ('127.0.0.1', 'localhost', '::1')
    if host not in ('127.0.0.1', 'localhost') and not os.environ.get('ACCESS_PASSWORD'):
        print('WARNING: listening on the network without ACCESS_PASSWORD. Anyone who can reach this port can use the tool.')
    server = ThreadingHTTPServer((host, port), Handler)
    print('APIOrbit running at http://%s:%d  (press Ctrl+C to stop)' % ('localhost' if host == '127.0.0.1' else host, port))
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print('\nStopped.')


if __name__ == '__main__':
    main()
