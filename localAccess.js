// Network exposure of a local (desktop) install.
//
// A local install has no accounts: anyone who can reach its port can read every
// project and change every setting. So it listens on loopback only, and the
// only way onto the network is an explicit GENSTUDIO_HOST plus an access token
// (GENSTUDIO_ACCESS_TOKEN) that every caller from another machine must present.
// Deliberately env-only, with no Settings toggle: /api/settings itself is
// unauthenticated, so a toggle there could be flipped by the very callers it is
// meant to keep out.
//
// Server mode (GENSTUDIO_MODE=server) is network-facing by design, gated by the
// JWT in auth.js, and only borrows GENSTUDIO_HOST as a bind override from here.
import { createHash, timingSafeEqual } from 'node:crypto';
import { posix } from 'node:path';
import { isProtectedPath } from './serverMode.js';

const LOOPBACK_HOSTS = ['127.0.0.1', '::1'];

function configuredHost(env) {
  return String(env?.GENSTUDIO_HOST ?? '').trim().replace(/^\[(.*)\]$/, '$1');
}

// The addresses to listen on; null means "no host", i.e. every interface.
// Loopback is two sockets, see listenOnHosts(). A non-loopback GENSTUDIO_HOST
// keeps loopback bound alongside it: the desktop shell loads
// http://localhost:<port>, runtime.json advertises 127.0.0.1, and local MCP
// clients and the loopback-only routes would otherwise be cut off. 0.0.0.0
// already holds 127.0.0.1 (and binding both fails on Linux), :: holds both.
export function resolveBindHosts({ mode, env }) {
  const host = configuredHost(env);
  if (host.toLowerCase() === 'localhost') return [...LOOPBACK_HOSTS];
  if (!host) return mode === 'server' ? [null] : [...LOOPBACK_HOSTS];
  if (isLoopbackAddress(host) || host === '::') return [host];
  if (host === '0.0.0.0') return [host, '::1'];
  return [host, ...LOOPBACK_HOSTS];
}

// A loopback address or host name, as written in GENSTUDIO_HOST or reported as
// a socket's remote address. Anything else - wildcards, LAN addresses, host
// names that might resolve anywhere - counts as reachable from other machines.
export function isLoopbackAddress(address) {
  const value = String(address ?? '').trim().toLowerCase().replace(/^\[(.*)\]$/, '$1');
  if (value === 'localhost' || value === '::1') return true;
  const ipv4 = value.startsWith('::ffff:') ? value.slice(7) : value;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(ipv4);
}

// True when a LOCAL install has been told to listen beyond loopback. Server
// mode always answers false: it is network-facing by design and has its own
// JWT gate, so nothing that keys off this applies to it.
export function isNetworkOptIn({ mode, env }) {
  if (mode === 'server') return false;
  const host = configuredHost(env);
  return Boolean(host) && !isLoopbackAddress(host);
}

// The token a network-exposed local install demands from other machines, or
// null when there is nothing to demand. Throws when one is required and
// missing: a LAN-reachable backend with no auth is the very thing this guards
// against, so it must not come up at all.
export function resolveAccessToken({ mode, env }) {
  if (!isNetworkOptIn({ mode, env })) return null;
  const token = String(env?.GENSTUDIO_ACCESS_TOKEN ?? '').trim();
  if (token) return token;
  throw new Error(
    `GENSTUDIO_ACCESS_TOKEN must be set when GENSTUDIO_HOST (${configuredHost(env)}) exposes the backend beyond this machine. ` +
    'Generate one with: node -e "console.log(require(\'node:crypto\').randomBytes(32).toString(\'hex\'))" - ' +
    'or unset GENSTUDIO_HOST to keep the backend on loopback.'
  );
}

const DENIED = Object.freeze({
  action: 'deny',
  status: 401,
  error: 'This 3D Gen Studio backend requires its access token (GENSTUDIO_ACCESS_TOKEN) from other machines.'
});

// Distinct from auth.js's AUTH_COOKIE: that one carries a server-mode JWT and
// the two must never be mistaken for each other.
export const ACCESS_COOKIE = 'genstudio_access';

// Constant time regardless of where, or whether, the two differ: both sides are
// hashed first so the lengths always match.
function tokenMatches(candidate, token) {
  if (typeof candidate !== 'string' || !candidate || !token) return false;
  const digest = value => createHash('sha256').update(value).digest();
  return timingSafeEqual(digest(candidate), digest(token));
}

function readCookie(header, name) {
  for (const pair of String(header || '').split(';')) {
    const index = pair.indexOf('=');
    if (index < 0 || pair.slice(0, index).trim() !== name) continue;
    try {
      return decodeURIComponent(pair.slice(index + 1).trim());
    } catch {
      return null;
    }
  }
  return null;
}

function presentedTokens(headers) {
  const tokens = [];
  const authorization = String(headers?.authorization || '');
  if (authorization.startsWith('Bearer ')) tokens.push(authorization.slice(7).trim());
  const cookie = readCookie(headers?.cookie, ACCESS_COOKIE);
  if (cookie) tokens.push(cookie);
  return tokens;
}

// Was the request addressed to this machine by a loopback name? Reads the Host
// header ("localhost:3001", "[::1]:3001"); no Host at all counts as yes.
function addressedToLoopback(headers) {
  const host = String(headers?.host ?? '').trim();
  if (!host) return true;
  const hostname = host.startsWith('[') ? host.slice(1, host.indexOf(']')) : host.split(':')[0];
  return isLoopbackAddress(hostname);
}

function splitUrl(url) {
  const value = String(url || '/');
  const index = value.indexOf('?');
  return index < 0
    ? { rawPath: value, params: new URLSearchParams() }
    : { rawPath: value.slice(0, index), params: new URLSearchParams(value.slice(index + 1)) };
}

// Every spelling of a request path that some layer may act on. Express routes
// on the raw path, case-insensitively, leaving %2f inside a single parameter;
// express.static percent-decodes and resolves '..'; Windows file lookups ignore
// case. The gate checks all of them, so a spelling can only make a path MORE
// gated: protected if any of them is, exempt only if all of them are. null
// means "cannot be read safely" and is treated as gated.
function pathSpellings(rawPath) {
  const trim = value => (value.length > 1 ? value.replace(/\/+$/, '') : value);
  const raw = trim(rawPath.toLowerCase());
  let decoded;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return null;
  }
  const canonical = trim(posix.normalize(`/${decoded.replace(/\\/g, '/')}`).toLowerCase());
  return [raw, canonical];
}

// Answered without a token: /api/health is a liveness probe with nothing
// private in it, and /mcp enforces its own rule (settings.mcp.token, or
// loopback-only without one) in mcp/http.js, which remote MCP clients rely on.
const UNGATED_PATHS = new Set(['/api/health', '/mcp']);

const COOKIE_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;

function accessCookie(token) {
  return `${ACCESS_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${COOKIE_MAX_AGE_SECONDS}`;
}

// The same URL minus its token parameter. Always one leading slash, so a path
// such as //evil.example cannot come back as a protocol-relative redirect.
function withoutTokenParam(rawPath, params) {
  const rest = new URLSearchParams(params);
  rest.delete('token');
  const query = rest.toString();
  return `/${rawPath.replace(/^[/\\]+/, '')}${query ? `?${query}` : ''}`;
}

// What the local access gate does with one request. Pure, so every branch is
// testable without a socket: { action: 'allow' }, { action: 'deny', status,
// error }, or { action: 'redirect', location, cookie }.
//
// Loopback callers are never asked for anything - the desktop shell and MCP
// clients on the same machine work exactly as before - as long as they also
// ADDRESS this machine by a loopback name. A loopback socket with a foreign Host
// is a DNS-rebound page or a local reverse proxy speaking for someone else, and
// the origin guard does not pin Host once the network opt-in is on. A missing
// Host (HTTP/1.0, raw sockets) is not a browser and keeps the exemption.
// Others must present the token as a bearer or in the cookie for the API and
// asset bytes. The SPA shell
// stays public so a browser can be pointed at /?token=<token> once, Jupyter
// style: that sets the cookie and redirects to the same URL without the token.
export function decideLocalAccess({ method, url, remoteAddress, headers }, token) {
  if (isLoopbackAddress(remoteAddress) && addressedToLoopback(headers)) return { action: 'allow' };
  const { rawPath, params } = splitUrl(url);
  const spellings = pathSpellings(rawPath);
  if (spellings?.every(pathname => UNGATED_PATHS.has(pathname))) return { action: 'allow' };
  const isPublic = spellings !== null && !spellings.some(isProtectedPath);

  const fromQuery = params.get('token');
  if (isPublic && fromQuery !== null && (method === 'GET' || method === 'HEAD')) {
    if (!tokenMatches(fromQuery, token)) return DENIED;
    return { action: 'redirect', location: withoutTokenParam(rawPath, params), cookie: accessCookie(token) };
  }

  if (presentedTokens(headers).some(candidate => tokenMatches(candidate, token))) return { action: 'allow' };
  if (isPublic) return { action: 'allow' };
  return DENIED;
}

// The Cookie header minus the access cookie, or undefined when nothing is left.
// Once the gate has read it, nothing downstream needs it - and the gateway
// (gateway.js) forwards cookies to a configured shared server, which must not
// learn this machine's token.
export function withoutAccessCookie(header) {
  if (header === undefined) return undefined;
  const kept = String(header).split(';')
    .map(pair => pair.trim())
    .filter(pair => {
      const index = pair.indexOf('=');
      return pair && (index < 0 ? pair : pair.slice(0, index)).trim() !== ACCESS_COOKIE;
    });
  return kept.length ? kept.join('; ') : undefined;
}

// Mount before anything that serves data - including the gateway, which
// forwards /api/* to a shared server with this install's own credentials. A
// no-op unless resolveAccessToken() returned a token, i.e. local mode opted in
// to the network; on loopback every caller is local anyway.
export function mountLocalAccessGate(app, { token }) {
  if (!token) return;

  app.use((req, res, next) => {
    const decision = decideLocalAccess({
      method: req.method,
      url: req.originalUrl,
      remoteAddress: req.socket.remoteAddress,
      headers: req.headers
    }, token);

    if (decision.action === 'redirect') {
      res.setHeader('Set-Cookie', decision.cookie);
      res.setHeader('Cache-Control', 'no-store');
      return res.redirect(302, decision.location);
    }
    if (decision.action === 'deny') {
      return res.status(decision.status).json({ error: decision.error });
    }

    const cookie = withoutAccessCookie(req.headers.cookie);
    if (cookie === undefined) delete req.headers.cookie;
    else req.headers.cookie = cookie;
    return next();
  });
}

// Binding loopback means two sockets: on Windows, Node resolves "localhost" to
// ::1 first, and the desktop shell loads http://localhost:<port>. A machine with
// IPv6 switched off cannot bind ::1 at all, which only costs that second
// socket - but only when it IS a second one; a host the user named explicitly
// failing to bind is an error like any other.
const OPTIONAL_BIND_ERRORS = new Set(['EADDRNOTAVAIL', 'EAFNOSUPPORT']);

export function listenOnHosts(app, port, hosts, { onListening, onError }) {
  const bound = [];
  let pending = hosts.length;
  let failed = false;

  const settle = () => {
    pending -= 1;
    if (pending === 0 && !failed) onListening(hosts.filter(host => bound.includes(host)));
  };

  return hosts.map(host => {
    const server = host === null ? app.listen(port) : app.listen(port, host);
    server.once('listening', () => {
      bound.push(host);
      settle();
    });
    server.on('error', err => {
      if (hosts.length > 1 && host === '::1' && OPTIONAL_BIND_ERRORS.has(err.code)) {
        console.warn(`Could not also listen on [::1] (${err.code}) - IPv6 loopback is unavailable; http://127.0.0.1:${port} still works.`);
        return settle();
      }
      failed = true;
      onError(err, host);
    });
    return server;
  });
}
