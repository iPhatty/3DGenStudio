// Where the backend listens.
//
// A local (desktop) install has no accounts: anyone who can reach its port can
// read every project and change every setting. So it listens on loopback only,
// and nothing - no setting, env var or token - opens it to the network (see
// docs/adr/0001-local-install-is-loopback-only.md). Using the app from another
// computer is what server mode is for; reaching your own install from elsewhere
// works through a tunnel that arrives on localhost.
//
// Server mode (GENSTUDIO_MODE=server) is network-facing by design, gated by the
// JWT in auth.js, and may move its bind address with GENSTUDIO_HOST.

const LOOPBACK_HOSTS = ['127.0.0.1', '::1'];

function configuredHost(env) {
  return String(env?.GENSTUDIO_HOST ?? '').trim().replace(/^\[(.*)\]$/, '$1');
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

function refuseNetworkHost(host) {
  return new Error(
    `GENSTUDIO_HOST=${host} would open this local install to other machines, and the local install only listens on this machine: it has no accounts, so anyone who reached it could read every project and change every setting. ` +
    'To use 3D Gen Studio over a network, run it in server mode (GENSTUDIO_MODE=server, with sign-in). ' +
    'To reach this machine from elsewhere, tunnel to localhost over SSH (ssh -L 3001:localhost:3001 you@this-machine) or Tailscale (tailscale serve). ' +
    'Otherwise unset GENSTUDIO_HOST, or set it to localhost, 127.0.0.1 or ::1.'
  );
}

// The addresses to listen on; null means "no host", i.e. every interface.
// Loopback is two sockets, see listenOnHosts(). Throws for a local install told
// to listen beyond loopback: silently binding loopback instead would leave the
// user wondering why their LAN setup does not work.
//
// In server mode an explicit GENSTUDIO_HOST keeps loopback bound alongside it,
// for the container healthcheck. 0.0.0.0 already holds 127.0.0.1 (and binding
// both fails on Linux), :: holds both.
export function resolveBindHosts({ mode, env }) {
  const host = configuredHost(env);
  if (!host) return mode === 'server' ? [null] : [...LOOPBACK_HOSTS];
  if (host.toLowerCase() === 'localhost') return [...LOOPBACK_HOSTS];
  if (isLoopbackAddress(host)) return [host];
  if (mode !== 'server') throw refuseNetworkHost(host);
  if (host === '::') return [host];
  if (host === '0.0.0.0') return [host, '::1'];
  return [host, ...LOOPBACK_HOSTS];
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
