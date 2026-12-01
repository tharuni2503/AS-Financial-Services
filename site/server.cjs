/**
 * Lightweight static server for the new AS Financial premium frontend.
 * It never contains business logic for lending and never holds API keys.
 * Enquiry submissions and a method-safe, full-parity admin API allowlist are
 * forwarded to the existing secured backend (known deployment origin
 * https://as-financial.vercel.app). Set AS_API_ORIGIN explicitly in production
 * rather than relying on the default. Session cookies and CSRF tokens are passed
 * through; no credentials are stored here. No success is reported unless the
 * backend confirms it.
 *
 * The admin proxy strips the upstream Domain so the session cookie is scoped
 * to the current host. It also strips Secure only on http://localhost; on an
 * HTTPS deployment the Secure flag is preserved.
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');

const PORT = Number(process.env.SITE_PORT || 4173);
const PUBLIC_DIR = path.join(__dirname, 'public');
const API_ORIGIN = (process.env.AS_API_ORIGIN || 'https://as-financial.vercel.app').replace(/\/$/, '');

// Client IP handling. Only a configured platform proxy may supply forwarded
// headers; the API receives a signed IP so a caller cannot spoof its own rate
// limit bucket by inventing X-Forwarded-For.
const TRUST_PLATFORM_IP = process.env.AS_TRUST_PLATFORM_IP === '1';
const CLIENT_IP_SECRET = process.env.AS_CLIENT_IP_SECRET || '';
const firstValue = (value) => String(value || '').split(',')[0].trim();

function clientIp(req) {
  if (TRUST_PLATFORM_IP) {
    const forwarded = firstValue(req.headers && req.headers['x-forwarded-for']);
    if (forwarded) return forwarded;
  }
  return firstValue(req.socket && req.socket.remoteAddress) || 'unknown';
}

function signedClientIpHeaders(req) {
  const ip = clientIp(req);
  if (!CLIENT_IP_SECRET) return {};
  const sig = crypto.createHmac('sha256', CLIENT_IP_SECRET).update(ip).digest('hex');
  return { 'x-as-client-ip': ip, 'x-as-client-ip-sig': sig };
}

function requestProto(req) {
  if (TRUST_PLATFORM_IP) {
    const forwarded = firstValue(req.headers && req.headers['x-forwarded-proto']);
    if (forwarded) return forwarded;
  }
  return (req && req.socket && req.socket.encrypted) ? 'https' : 'http';
}

// Method-safe allowlist for the full-parity admin portal. Dynamic id segments
// are matched as a single path segment so no other backend route is exposed.
const ADMIN_API_ROUTES = [
  { methods: ['POST'], path: '/api/login' },
  { methods: ['GET'], path: '/api/session' },
  { methods: ['POST'], path: '/api/logout' },
  { methods: ['POST'], path: '/api/forgot-password' },
  { methods: ['POST'], path: '/api/reset-password' },
  { methods: ['POST'], path: '/api/change-password' },

  { methods: ['GET', 'POST', 'PATCH', 'DELETE'], path: '/api/enquiries' },
  { methods: ['GET', 'PATCH', 'DELETE'], pattern: /^\/api\/enquiries\/[^/]+$/ },
  { methods: ['GET'], path: '/api/follow-ups' },
  { methods: ['GET'], path: '/api/follow-ups/summary' },

  { methods: ['GET'], path: '/api/admin/analytics' },
  { methods: ['GET', 'POST'], path: '/api/admin/notifications' },
  { methods: ['PATCH', 'DELETE'], pattern: /^\/api\/admin\/notifications\/[^/]+$/ },
  { methods: ['GET', 'POST', 'PATCH', 'DELETE'], path: '/api/admin/leads' },
  { methods: ['PATCH', 'DELETE'], pattern: /^\/api\/admin\/leads\/[^/]+$/ },
  { methods: ['GET', 'POST', 'PATCH', 'DELETE'], path: '/api/admin/applications' },
  { methods: ['PATCH', 'DELETE'], pattern: /^\/api\/admin\/applications\/[^/]+$/ },
  { methods: ['GET'], path: '/api/admin/google-reviews' },
  { methods: ['POST'], path: '/api/admin/resolve-logo' },
  { methods: ['GET'], path: '/api/admin/import-article' },
  { methods: ['GET'], path: '/api/admin/store' },
  { methods: ['PUT'], pattern: /^\/api\/admin\/store\/[^/]+$/ },

  { methods: ['GET'], path: '/api/content' },
  { methods: ['PUT'], pattern: /^\/api\/content\/[^/]+$/ },
  { methods: ['GET', 'POST', 'PATCH', 'DELETE'], path: '/api/users' },
  { methods: ['PATCH', 'DELETE'], pattern: /^\/api\/users\/[^/]+$/ },
  { methods: ['POST'], pattern: /^\/api\/users\/[^/]+\/reset-token$/ },
  { methods: ['GET'], path: '/api/sessions' },
  { methods: ['POST'], path: '/api/sessions/revoke-others' },
  { methods: ['DELETE'], pattern: /^\/api\/sessions\/[^/]+$/ },
  { methods: ['GET'], path: '/api/audit' }
];

// Local-only helper: asks the backend whether a session exists, but returns a
// calm 200 for signed-out visitors so the private login screen logs no errors.
const LOCAL_ADMIN_API_PATHS = new Set(['/api/admin/session-status']);

function adminRouteAllowed(method, pathname) {
  return ADMIN_API_ROUTES.some((route) => route.methods.includes(method) && (
    route.path === pathname || (route.pattern instanceof RegExp && route.pattern.test(pathname))
  ));
}

const COMPRESSIBLE = new Set(['.html', '.css', '.js', '.mjs', '.json', '.svg', '.txt', '.xml']);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8'
};

function securityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'self'",
      "base-uri 'self'",
      "object-src 'none'",
      "frame-ancestors 'self'",
      "script-src 'self' 'unsafe-inline' https://challenges.cloudflare.com",
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
      "font-src 'self' https://fonts.gstatic.com",
      "img-src 'self' data: https://challenges.cloudflare.com",
      "connect-src 'self' https://challenges.cloudflare.com",
      "frame-src https://challenges.cloudflare.com https://www.google.com https://maps.google.com"
    ].join('; ')
  );
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function resolveFile(urlPath) {
  let decoded;
  try {
    decoded = decodeURIComponent(urlPath.split('?')[0]);
  } catch {
    return null;
  }
  const clean = decoded.replace(/\\/g, '/').replace(/\/+$/, '') || '/';
  const relative = clean === '/' ? 'index.html' : clean.replace(/^\/+/, '');
  const candidates = [];
  if (!path.extname(relative)) {
    candidates.push(path.join(PUBLIC_DIR, `${relative}.html`), path.join(PUBLIC_DIR, relative, 'index.html'));
  } else {
    candidates.push(path.join(PUBLIC_DIR, relative));
  }
  for (const candidate of candidates) {
    const resolved = path.resolve(candidate);
    if (resolved.startsWith(PUBLIC_DIR + path.sep) || resolved === path.join(PUBLIC_DIR, 'index.html')) {
      if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) return resolved;
    }
  }
  return null;
}

async function proxyEnquiry(req, res) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = Buffer.concat(chunks);
  try {
    const response = await fetch(`${API_ORIGIN}/api/enquiries`, {
      method: 'POST',
      headers: Object.assign({
        'Content-Type': req.headers['content-type'] || 'application/json',
        Accept: 'application/json',
        'User-Agent': 'AS-Premium-Site/1.0'
      }, signedClientIpHeaders(req)),
      body,
      signal: AbortSignal.timeout(15000)
    });
    const text = await response.text();
    res.writeHead(response.status, {
      'Content-Type': response.headers.get('content-type') || 'application/json; charset=utf-8',
      'Cache-Control': 'no-store'
    });
    res.end(text);
  } catch (error) {
    console.error('[enquiry] proxy failed:', error && error.stack ? error.stack : error);
    sendJson(res, 503, {
      ok: false,
      error: 'Our enquiry service is temporarily unavailable. Please call or WhatsApp our advisor instead.'
    });
  }
}

async function proxyHealth(res) {
  try {
    const response = await fetch(`${API_ORIGIN}/api/health`, {
      headers: { Accept: 'application/json', 'User-Agent': 'AS-Premium-Site/1.0' },
      signal: AbortSignal.timeout(15000)
    });
    const text = await response.text();
    res.writeHead(response.status, {
      'Content-Type': response.headers.get('content-type') || 'application/json; charset=utf-8',
      'Cache-Control': 'no-store'
    });
    res.end(text);
  } catch {
    sendJson(res, 503, { ok: false, service: 'as-financial-premium-site', backend: 'unavailable' });
  }
}

function forwardSetCookie(upstream, res, req) {
  const cookies = typeof upstream.headers.getSetCookie === 'function'
    ? upstream.headers.getSetCookie()
    : (upstream.headers.get('set-cookie') ? [upstream.headers.get('set-cookie')] : []);
  if (!cookies.length) return;
  const host = String(req && req.headers && req.headers.host || '');
  const proto = requestProto(req);
  const localHttp = proto === 'http' && /^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(host);
  const scopedCookies = cookies.map((cookie) => cookie
    .split(';')
    .filter((part) => {
      if (/^\s*domain=/i.test(part)) return false;
      if (/^\s*secure$/i.test(part) && localHttp) return false;
      return true;
    })
    .join('; '));
  res.setHeader('Set-Cookie', scopedCookies);
}

async function proxyApi(req, res, requestUrl) {
  const isStatusProbe = requestUrl.pathname === '/api/admin/session-status';
  const method = String(req.method || 'GET').toUpperCase();
  if (!adminRouteAllowed(method, requestUrl.pathname) && !isStatusProbe) {
    sendJson(res, 405, { ok: false, error: 'Method not allowed for this admin route' });
    return;
  }
  if (isStatusProbe && method !== 'GET') {
    sendJson(res, 405, { ok: false, error: 'Method not allowed' });
    return;
  }

  const chunks = [];
  if (method !== 'GET' && method !== 'HEAD') {
    for await (const chunk of req) chunks.push(chunk);
  }
  const body = Buffer.concat(chunks);

  const headers = Object.assign({
    accept: 'application/json',
    'user-agent': 'AS-Premium-Admin/1.0'
  }, signedClientIpHeaders(req));
  if (req.headers.cookie) headers.cookie = req.headers.cookie;
  if (req.headers['x-csrf-token']) headers['x-csrf-token'] = req.headers['x-csrf-token'];
  if (body.length && req.headers['content-type']) headers['content-type'] = req.headers['content-type'];

  const upstreamPath = isStatusProbe ? '/api/session' : requestUrl.pathname;
  try {
    const response = await fetch(`${API_ORIGIN}${upstreamPath}${requestUrl.search}`, {
      method,
      headers,
      body: method === 'GET' || method === 'HEAD' ? undefined : body,
      redirect: 'manual',
      signal: AbortSignal.timeout(10000)
    });
    const text = await response.text();

    if (isStatusProbe && response.status === 401) {
      sendJson(res, 200, { signedIn: false });
      return;
    }
    if (isStatusProbe && response.ok) {
      const session = JSON.parse(text || '{}');
      sendJson(res, 200, Object.assign({ signedIn: true }, session));
      return;
    }

    forwardSetCookie(response, res, req);
    res.writeHead(response.status, {
      'Content-Type': response.headers.get('content-type') || 'application/json; charset=utf-8',
      'Cache-Control': 'no-store'
    });
    res.end(text);
  } catch {
    sendJson(res, 503, {
      ok: false,
      error: 'The admin service is temporarily unavailable. Please try again shortly.'
    });
  }
}

async function handleRequest(req, res) {
  securityHeaders(res);
  const urlPath = req.url || '/';
  const requestUrl = new URL(urlPath, 'http://localhost');

  if (requestUrl.pathname === '/api/health') {
    await proxyHealth(res);
    return;
  }
  // Visual QA intentionally exercises the bundled-content fallback. The
  // isolated CI backend has no published editorial records by design.
  if (process.env.AS_VISUAL_TEST === '1' && requestUrl.pathname === '/api/content') {
    sendJson(res, 503, { ok: false, error: 'No published CI fixture content' });
    return;
  }
  if (requestUrl.pathname === '/api/enquiries' && req.method === 'POST') {
    await proxyEnquiry(req, res);
    return;
  }
  const apiMethod = String(req.method || 'GET').toUpperCase();
  if (LOCAL_ADMIN_API_PATHS.has(requestUrl.pathname) || adminRouteAllowed(apiMethod, requestUrl.pathname)) {
    await proxyApi(req, res, requestUrl);
    return;
  }
  if (requestUrl.pathname.startsWith('/api/')) {
    sendJson(res, 404, { ok: false, error: 'Not found' });
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendJson(res, 405, { ok: false, error: 'Method not allowed' });
    return;
  }

  let file = resolveFile(urlPath);
  const status = file ? 200 : 404;
  if (!file) file = path.join(PUBLIC_DIR, '404.html');
  const ext = path.extname(file).toLowerCase();
  res.setHeader('Content-Type', MIME[ext] || 'application/octet-stream');
  // Development-friendly revalidation; a CDN can add immutable caching in production.
  res.setHeader('Cache-Control', 'no-cache');
  if (ext === '.html') {
    const privatePage = path.basename(file) === 'admin.html';
    res.setHeader('X-Robots-Tag', status === 404 || privatePage ? 'noindex, nofollow' : 'index, follow');
  }
  let body;
  try {
    body = await fs.promises.readFile(file);
  } catch {
    sendJson(res, 404, { ok: false, error: 'Not found' });
    return;
  }
  const compressed = COMPRESSIBLE.has(ext) && /\bgzip\b/i.test(req.headers['accept-encoding'] || '');
  if (compressed) {
    body = zlib.gzipSync(body, { level: 6 });
    res.setHeader('Content-Encoding', 'gzip');
    res.setHeader('Vary', 'Accept-Encoding');
  }
  res.setHeader('Content-Length', body.length);
  res.writeHead(status);
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  res.end(body);
}

const server = http.createServer(handleRequest);

if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`AS Financial premium site: http://localhost:${PORT}`);
    console.log(`Enquiry API origin: ${API_ORIGIN}`);
  });
}

module.exports = handleRequest;
