// Origin/Host guard: which browser requests may reach the API at all.
//
// The API has no CSRF tokens and, in a desktop install, no authentication, so
// the browser's own Origin / Sec-Fetch-Site headers are the line between "the
// app's UI" and "some other web page the user happens to have open". CORS alone
// is not that line: a CORS-"simple" request (a plain GET, a multipart POST)
// still RUNS on the server even when the browser hides the response, so a
// disallowed origin is refused here, before any handler sees the request.
//
// Who is allowed:
//   * the request's own origin (the desktop shell, the SPA the server serves),
//     including PUBLIC_BASE_URL behind a reverse proxy;
//   * the Vite dev UI on :5173, outside production;
//   * GENSTUDIO_ALLOWED_ORIGINS, comma-separated exact origins, for a UI served
//     from somewhere else (see VITE_SERVER_ORIGIN in src/config.js).
// A request with neither Origin nor Sec-Fetch-Site is not from a browser (curl,
// MCP clients, the gateway, the Python services) and passes.
//
// Local mode also pins the Host header to loopback. That is the DNS-rebinding
// defence: a page on attacker.example that re-points its own name at 127.0.0.1
// is "same-origin" with itself as far as the browser is concerned, and only the
// Host header gives it away. Skipped when the user opted the backend in to
// network access: the access gate (localAccess.js) then demands the token from
// any caller not addressing a loopback Host, rebound pages included. Also
// skipped in server mode, which
// sits behind reverse proxies with arbitrary hostnames.
import cors from 'cors';
import process from 'node:process';

const DEV_ORIGINS = ['http://localhost:5173', 'http://127.0.0.1:5173'];
const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]']);

function header(req, name) {
  const value = req.headers?.[name];
  return String(Array.isArray(value) ? value[0] : (value || '')).trim();
}

function firstListValue(value) {
  return value.split(',')[0].trim();
}

// "https://Example.com:443" -> "https://example.com". null for anything that is
// not an http(s) origin, including the literal "null" sandboxed frames send.
function normalizeOrigin(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.origin;
  } catch {
    return null;
  }
}

// Every origin this request could have been addressed to. Behind a TLS proxy
// the connection only knows the internal hop, so the X-Forwarded-* values count
// too. Trusting them here is safe whatever TRUST_PROXY_HEADERS says: a page
// cannot put X-Forwarded-* on a cross-origin request without a preflight, and
// the preflight itself is refused for a foreign origin.
function ownOrigins(req) {
  const protocols = new Set([req.protocol || 'http']);
  const hosts = new Set([header(req, 'host')]);

  const forwardedProto = firstListValue(header(req, 'x-forwarded-proto')).toLowerCase();
  if (forwardedProto === 'http' || forwardedProto === 'https') protocols.add(forwardedProto);

  const forwardedHost = firstListValue(header(req, 'x-forwarded-host'));
  if (forwardedHost) {
    hosts.add(forwardedHost);
    const forwardedPort = firstListValue(header(req, 'x-forwarded-port'));
    if (!forwardedHost.includes(':') && /^\d{1,5}$/.test(forwardedPort)) {
      hosts.add(`${forwardedHost}:${forwardedPort}`);
    }
  }

  const origins = new Set();
  for (const protocol of protocols) {
    for (const host of hosts) {
      if (!host) continue;
      const origin = normalizeOrigin(`${protocol}://${host}`);
      if (origin) origins.add(origin);
    }
  }
  return origins;
}

// Origins allowed regardless of where the request was sent.
function configuredOrigins({ nodeEnv, allowedOrigins, publicBaseUrl }) {
  const listed = [publicBaseUrl, ...String(allowedOrigins || '').split(',')]
    .map(entry => String(entry || '').trim())
    .filter(Boolean)
    .map(normalizeOrigin)
    .filter(Boolean);
  return new Set([...(nodeEnv === 'production' ? [] : DEV_ORIGINS), ...listed]);
}

// "localhost:3001" -> "localhost", "[::1]:3001" -> "[::1]".
function hostnameOf(host) {
  const lower = host.toLowerCase();
  if (lower.startsWith('[')) return lower.slice(0, lower.indexOf(']') + 1);
  return lower.split(':')[0];
}

/**
 * The one allowlist. Drives both the guard (may this request run at all?) and
 * the cors middleware (may the page read the response?).
 *
 * `config` is { mode, networkOptIn, nodeEnv, allowedOrigins, publicBaseUrl }
 * where allowedOrigins is the raw GENSTUDIO_ALLOWED_ORIGINS string.
 */
export function isAllowedOrigin(origin, req, config) {
  const normalized = normalizeOrigin(origin);
  if (!normalized) return false;
  return configuredOrigins(config).has(normalized) || ownOrigins(req).has(normalized);
}

/**
 * May this request reach any handler? `req` needs only `protocol` and
 * lower-cased `headers`. Returns { allowed: true } or
 * { allowed: false, status, error }.
 */
export function evaluateRequest(req, config) {
  if (config.mode !== 'server' && !config.networkOptIn) {
    const host = header(req, 'host');
    if (!LOOPBACK_HOSTNAMES.has(hostnameOf(host))) {
      return {
        allowed: false,
        status: 403,
        error: `This local 3D Gen Studio server only answers to localhost, not ${host || 'a request without a Host header'}.`
      };
    }
  }

  const origin = header(req, 'origin');
  const secFetchSite = header(req, 'sec-fetch-site').toLowerCase();
  if (origin) {
    // The browser's own same-origin verdict is believed even when the origin
    // does not match Host: a reverse proxy that rewrites Host without sending
    // X-Forwarded-Host would otherwise lock the SPA out of its own server. A
    // web page cannot forge Sec-Fetch-Site.
    if (secFetchSite === 'same-origin' || isAllowedOrigin(origin, req, config)) return { allowed: true };
    return {
      allowed: false,
      status: 403,
      error: `Requests from ${origin} are not allowed. Add it to GENSTUDIO_ALLOWED_ORIGINS if it is your own UI.`
    };
  }
  if (secFetchSite === 'cross-site') {
    // <img>, <video> and plain links send no Origin, only a Referer, which the
    // default referrer policy still sends cross-site as at least the origin. A
    // UI served from another machine (GENSTUDIO_ALLOWED_ORIGINS) needs this to
    // show its thumbnails.
    const referer = header(req, 'referer');
    if (referer && isAllowedOrigin(referer, req, config)) return { allowed: true };
    return { allowed: false, status: 403, error: 'Cross-site requests are not allowed.' };
  }
  return { allowed: true };
}

// Mount FIRST, ahead of the local-only guard, the gateway, the body parsers and
// auth, so a refused request never reaches anything. Also installs cors(), so
// the allowlist above is the only one.
export function mountOriginGuard(app, { mode, networkOptIn = false, env = process.env }) {
  const config = {
    mode,
    networkOptIn,
    nodeEnv: env.NODE_ENV,
    allowedOrigins: env.GENSTUDIO_ALLOWED_ORIGINS,
    publicBaseUrl: env.PUBLIC_BASE_URL
  };

  app.use((req, res, next) => {
    const verdict = evaluateRequest(req, config);
    if (verdict.allowed) return next();
    res.status(verdict.status).json({ error: verdict.error });
  });

  // `origin: true` echoes the request's own Origin; false sends no CORS headers.
  // Never '*'.
  app.use(cors((req, callback) => {
    callback(null, { origin: isAllowedOrigin(req.headers.origin, req, config) });
  }));
}
