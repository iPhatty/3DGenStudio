// node localAccess.test.mjs
//
// Local-mode network access (localAccess.js): where the backend binds, when the
// access token is required, and what the access gate lets through.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import process from 'node:process';
import {
  ACCESS_COOKIE,
  decideLocalAccess,
  isNetworkOptIn,
  listenOnHosts,
  resolveAccessToken,
  resolveBindHosts,
  withoutAccessCookie
} from './localAccess.js';

let passed = 0;
const queued = [];
function test(name, fn) { queued.push([name, fn]); }

test('local mode with no GENSTUDIO_HOST binds IPv4 and IPv6 loopback', () => {
  assert.deepEqual(resolveBindHosts({ mode: 'local', env: {} }), ['127.0.0.1', '::1']);
});

test('GENSTUDIO_HOST=localhost is the same dual loopback bind as the default', () => {
  assert.deepEqual(resolveBindHosts({ mode: 'local', env: { GENSTUDIO_HOST: ' localhost ' } }), ['127.0.0.1', '::1']);
});

test('GENSTUDIO_HOST sets the bind address, and loopback stays reachable alongside it', () => {
  // The desktop shell loads http://localhost, runtime.json advertises
  // 127.0.0.1, and tokenless local MCP clients and the loopback-only routes
  // all need a loopback socket. 0.0.0.0 already covers 127.0.0.1; :: covers both.
  assert.deepEqual(resolveBindHosts({ mode: 'local', env: { GENSTUDIO_HOST: '0.0.0.0' } }), ['0.0.0.0', '::1']);
  assert.deepEqual(resolveBindHosts({ mode: 'local', env: { GENSTUDIO_HOST: '::' } }), ['::']);
  assert.deepEqual(resolveBindHosts({ mode: 'local', env: { GENSTUDIO_HOST: '192.168.1.50' } }), ['192.168.1.50', '127.0.0.1', '::1']);
});

test('an explicit loopback GENSTUDIO_HOST is taken as written', () => {
  assert.deepEqual(resolveBindHosts({ mode: 'local', env: { GENSTUDIO_HOST: '127.0.0.1' } }), ['127.0.0.1']);
});

test('a blank GENSTUDIO_HOST counts as unset', () => {
  assert.deepEqual(resolveBindHosts({ mode: 'local', env: { GENSTUDIO_HOST: '  ' } }), ['127.0.0.1', '::1']);
});

test('server mode binds every interface by default (null = no host given to listen)', () => {
  assert.deepEqual(resolveBindHosts({ mode: 'server', env: {} }), [null]);
});

test('GENSTUDIO_HOST overrides the bind address in server mode too', () => {
  assert.deepEqual(resolveBindHosts({ mode: 'server', env: { GENSTUDIO_HOST: '10.0.0.5' } }), ['10.0.0.5', '127.0.0.1', '::1']);
});

test('a bracketed IPv6 GENSTUDIO_HOST is unwrapped for listen()', () => {
  assert.deepEqual(resolveBindHosts({ mode: 'local', env: { GENSTUDIO_HOST: '[::]' } }), ['::']);
});

test('network opt-in is off by default and for every loopback GENSTUDIO_HOST', () => {
  assert.equal(isNetworkOptIn({ mode: 'local', env: {} }), false);
  for (const host of ['localhost', 'LOCALHOST', '127.0.0.1', '127.1.2.3', '::1', '[::1]', '::ffff:127.0.0.1']) {
    assert.equal(isNetworkOptIn({ mode: 'local', env: { GENSTUDIO_HOST: host } }), false, host);
  }
});

test('network opt-in is on for any non-loopback GENSTUDIO_HOST in local mode', () => {
  for (const host of ['0.0.0.0', '::', '192.168.1.50', 'fe80::1', 'studio.lan']) {
    assert.equal(isNetworkOptIn({ mode: 'local', env: { GENSTUDIO_HOST: host } }), true, host);
  }
});

test('server mode is never a local network opt-in (it has its own JWT gate)', () => {
  assert.equal(isNetworkOptIn({ mode: 'server', env: {} }), false);
  assert.equal(isNetworkOptIn({ mode: 'server', env: { GENSTUDIO_HOST: '0.0.0.0' } }), false);
});

test('no access token is needed (or read) while local mode stays on loopback', () => {
  assert.equal(resolveAccessToken({ mode: 'local', env: {} }), null);
  assert.equal(resolveAccessToken({ mode: 'local', env: { GENSTUDIO_ACCESS_TOKEN: 'ignored' } }), null);
  assert.equal(resolveAccessToken({ mode: 'local', env: { GENSTUDIO_HOST: '127.0.0.1' } }), null);
});

test('opting in without GENSTUDIO_ACCESS_TOKEN refuses, naming the missing variable', () => {
  for (const missing of [undefined, '', '   ']) {
    assert.throws(
      () => resolveAccessToken({ mode: 'local', env: { GENSTUDIO_HOST: '0.0.0.0', GENSTUDIO_ACCESS_TOKEN: missing } }),
      /GENSTUDIO_ACCESS_TOKEN/
    );
  }
});

test('opting in with GENSTUDIO_ACCESS_TOKEN returns the token', () => {
  const env = { GENSTUDIO_HOST: '0.0.0.0', GENSTUDIO_ACCESS_TOKEN: ' s3cret-token ' };
  assert.equal(resolveAccessToken({ mode: 'local', env }), 's3cret-token');
});

test('server mode never consults GENSTUDIO_ACCESS_TOKEN', () => {
  assert.equal(resolveAccessToken({ mode: 'server', env: { GENSTUDIO_HOST: '0.0.0.0' } }), null);
  assert.equal(resolveAccessToken({ mode: 'server', env: { GENSTUDIO_ACCESS_TOKEN: 'x' } }), null);
});

// --- the access gate -------------------------------------------------------
const TOKEN = 'correct-horse-battery-staple';
const LAN = '192.168.1.77';
const request = (url, { remoteAddress = LAN, headers = {}, method = 'GET' } = {}) => ({ method, url, remoteAddress, headers });
const decide = (url, options) => decideLocalAccess(request(url, options), TOKEN);

test('loopback requests pass without a token', () => {
  for (const remoteAddress of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) {
    assert.deepEqual(decide('/api/projects', { remoteAddress }), { action: 'allow' }, remoteAddress);
    assert.deepEqual(decide('/assets/images/1-2.png', { remoteAddress }), { action: 'allow' }, remoteAddress);
  }
});

test('loopback requests addressed to a loopback Host pass without a token', () => {
  for (const host of ['localhost:3001', '127.0.0.1:3001', '[::1]:3001', 'LOCALHOST']) {
    assert.deepEqual(decide('/api/projects', { remoteAddress: '127.0.0.1', headers: { host } }), { action: 'allow' }, host);
  }
});

// With the network opt-in on, the origin guard skips its Host pin, so this is
// the DNS-rebinding defence: a page on attacker.example re-pointed at 127.0.0.1
// arrives on a loopback socket but names its own host. A reverse proxy on this
// machine forwarding LAN users looks the same and must not wave them through.
test('a loopback socket addressed to a foreign Host still needs the token', () => {
  for (const host of ['attacker.example:3001', 'studio.lan', '192.168.1.50:3001']) {
    const options = { remoteAddress: '127.0.0.1', headers: { host } };
    assert.equal(decide('/api/projects', options).action, 'deny', host);
    assert.equal(decide('/assets/images/1-2.png', options).action, 'deny', host);
    assert.deepEqual(
      decide('/api/projects', { ...options, headers: { host, authorization: `Bearer ${TOKEN}` } }),
      { action: 'allow' },
      host
    );
  }
});

test('a non-loopback API request without a token is refused with 401', () => {
  const decision = decide('/api/projects');
  assert.equal(decision.action, 'deny');
  assert.equal(decision.status, 401);
});

test('the token as an Authorization bearer lets a non-loopback request through', () => {
  assert.deepEqual(decide('/api/projects', { headers: { authorization: `Bearer ${TOKEN}` } }), { action: 'allow' });
  assert.equal(decide('/api/projects', { headers: { authorization: 'Bearer nope' } }).action, 'deny');
  assert.equal(decide('/api/projects', { headers: { authorization: `Basic ${TOKEN}` } }).action, 'deny');
});

test('the token in the access cookie lets a non-loopback request through', () => {
  const cookie = `theme=dark; ${ACCESS_COOKIE}=${TOKEN}; other=1`;
  assert.deepEqual(decide('/api/projects', { headers: { cookie } }), { action: 'allow' });
  assert.deepEqual(decide('/assets/images/1-2.png', { headers: { cookie } }), { action: 'allow' });
  assert.equal(decide('/api/projects', { headers: { cookie: `${ACCESS_COOKIE}=wrong` } }).action, 'deny');
  assert.equal(decide('/api/projects', { headers: { cookie: `genstudio_token=${TOKEN}` } }).action, 'deny');
});

test('the SPA shell and its bundle stay public, so a browser can load the app', () => {
  for (const url of ['/', '/index.html', '/assets/index-DJ9Bu3Jb.js', '/assets/index-abc.css', '/assets', '/projects/3/graph', '/favicon.ico']) {
    assert.deepEqual(decide(url), { action: 'allow' }, url);
  }
});

test('user asset bytes and wiki media are gated like the API', () => {
  for (const url of ['/assets/images/1-2.png', '/assets/meshes/a.glb', '/wiki-media/x.png', '/api/settings']) {
    assert.equal(decide(url).action, 'deny', url);
  }
});

test('/api/health stays public so the backend can be probed', () => {
  assert.deepEqual(decide('/api/health'), { action: 'allow' });
});

test('/mcp is exempt: it keeps its own token rule', () => {
  for (const method of ['GET', 'POST', 'DELETE']) {
    assert.deepEqual(decide('/mcp', { method }), { action: 'allow' }, method);
  }
  assert.deepEqual(decide('/mcp?tools=graph', { method: 'POST' }), { action: 'allow' });
});

test('encoded, re-cased or dotted spellings of a gated path are still gated', () => {
  for (const url of [
    '/assets/%69mages/1-2.png',
    '/ASSETS/Images/1-2.png',
    '/assets/x/../images/1-2.png',
    '/assets/%2e%2e/assets/images/1-2.png',
    '/API/projects',
    '//api/projects',
    '/api%2Fprojects',
    '/assets\\images\\1-2.png',
    '/assets/%E0%A4%A/broken'
  ]) {
    assert.equal(decide(url).action, 'deny', url);
  }
});

test('decoding or dot-resolving a path can only make it more gated, never less', () => {
  // Express routes on the raw path (%2f stays inside one parameter), so a
  // spelling that canonicalises to a public or exempt path must not open an
  // /api route the router will still dispatch.
  for (const url of [
    '/api/projects/..%2f..%2fmcp',
    '/api/projects/%2e%2e%2f%2e%2e%2findex.html',
    '/api/projects/../../mcp',
    '/api/projects/..%5c..%5cmcp',
    '/wiki-media/..%2f..%2f'
  ]) {
    for (const method of ['GET', 'POST']) {
      assert.equal(decide(url, { method }).action, 'deny', `${method} ${url}`);
    }
  }
});

test('opening the app with ?token=<token> sets the cookie and redirects without it', () => {
  const decision = decide(`/?token=${TOKEN}`);
  assert.equal(decision.action, 'redirect');
  assert.equal(decision.location, '/');
  assert.match(decision.cookie, new RegExp(`^${ACCESS_COOKIE}=${TOKEN};`));
  assert.match(decision.cookie, /; HttpOnly/);
  assert.match(decision.cookie, /; SameSite=Lax/);
  assert.match(decision.cookie, /; Path=\//);
});

test('the token redirect keeps the rest of the URL', () => {
  const decision = decide(`/projects/3/graph?tab=cards&token=${encodeURIComponent(TOKEN)}&zoom=2`);
  assert.equal(decision.action, 'redirect');
  assert.equal(decision.location, '/projects/3/graph?tab=cards&zoom=2');
});

test('a wrong ?token= is refused and sets no cookie', () => {
  const decision = decide('/?token=wrong');
  assert.equal(decision.action, 'deny');
  assert.equal(decision.status, 401);
  assert.equal(decision.cookie, undefined);
});

test('?token= is not accepted as a credential for the API or asset bytes', () => {
  assert.equal(decide(`/api/projects?token=${TOKEN}`).action, 'deny');
  assert.equal(decide(`/assets/images/1-2.png?token=${TOKEN}`).action, 'deny');
});

test('the token redirect cannot be turned into an off-site redirect', () => {
  for (const url of [`//evil.example/?token=${TOKEN}`, `/\\evil.example/?token=${TOKEN}`, `///evil.example?token=${TOKEN}`]) {
    const decision = decide(url);
    assert.equal(decision.action, 'redirect', url);
    assert.match(decision.location, /^\/[^/\\]/, url);
  }
});

test('the access cookie is removed before a request goes any further', () => {
  assert.equal(withoutAccessCookie(`a=1; ${ACCESS_COOKIE}=${TOKEN}; b=2`), 'a=1; b=2');
  assert.equal(withoutAccessCookie(`${ACCESS_COOKIE}=${TOKEN}`), undefined);
  assert.equal(withoutAccessCookie('a=1'), 'a=1');
  assert.equal(withoutAccessCookie(undefined), undefined);
});

// --- binding -----------------------------------------------------------------
// A stand-in for an Express app: listen() hands back an emitter and the test
// decides, per host, whether it listens or fails.
function fakeApp(outcomes) {
  const calls = [];
  return {
    calls,
    listen(port, host) {
      const server = new EventEmitter();
      calls.push({ port, host });
      queueMicrotask(() => {
        const outcome = outcomes[String(host)];
        if (outcome) server.emit('error', Object.assign(new Error(outcome), { code: outcome }));
        else server.emit('listening');
      });
      return server;
    }
  };
}

function listenResult(app, port, hosts) {
  return new Promise(resolve => {
    listenOnHosts(app, port, hosts, {
      onListening: bound => resolve({ bound }),
      onError: err => resolve({ error: err.code })
    });
  });
}

test('every loopback host is bound on the same port', async () => {
  const app = fakeApp({});
  assert.deepEqual(await listenResult(app, 3917, ['127.0.0.1', '::1']), { bound: ['127.0.0.1', '::1'] });
  assert.deepEqual(app.calls, [{ port: 3917, host: '127.0.0.1' }, { port: 3917, host: '::1' }]);
});

test('a machine without IPv6 still comes up on 127.0.0.1', async () => {
  for (const code of ['EADDRNOTAVAIL', 'EAFNOSUPPORT']) {
    assert.deepEqual(await listenResult(fakeApp({ '::1': code }), 3917, ['127.0.0.1', '::1']), { bound: ['127.0.0.1'] });
  }
});

test('a port clash on any host is reported, not skipped', async () => {
  assert.deepEqual(await listenResult(fakeApp({ '::1': 'EADDRINUSE' }), 3917, ['127.0.0.1', '::1']), { error: 'EADDRINUSE' });
  assert.deepEqual(await listenResult(fakeApp({ '127.0.0.1': 'EADDRINUSE' }), 3917, ['127.0.0.1', '::1']), { error: 'EADDRINUSE' });
});

test('an explicitly configured host that cannot be bound is an error', async () => {
  assert.deepEqual(await listenResult(fakeApp({ '::1': 'EADDRNOTAVAIL' }), 3917, ['::1']), { error: 'EADDRNOTAVAIL' });
});

test('a null host listens on every interface (no host passed to listen)', async () => {
  const app = fakeApp({});
  assert.deepEqual(await listenResult(app, 3917, [null]), { bound: [null] });
  assert.deepEqual(app.calls, [{ port: 3917, host: undefined }]);
});

for (const [name, fn] of queued) {
  try {
    await fn();
    passed += 1;
  } catch (err) {
    console.error(`FAIL ${name}\n`, err);
    process.exitCode = 1;
  }
}
console.log(`${passed}/${queued.length} local access tests passed`);
