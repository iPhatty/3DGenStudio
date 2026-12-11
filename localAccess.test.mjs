// node localAccess.test.mjs
//
// Where the backend binds (localAccess.js): loopback only for a local install,
// every interface in server mode.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import process from 'node:process';
import { listenOnHosts, resolveBindHosts } from './localAccess.js';

let passed = 0;
const queued = [];
function test(name, fn) { queued.push([name, fn]); }

test('local mode with no GENSTUDIO_HOST binds IPv4 and IPv6 loopback', () => {
  assert.deepEqual(resolveBindHosts({ mode: 'local', env: {} }), ['127.0.0.1', '::1']);
});

test('GENSTUDIO_HOST=localhost is the same dual loopback bind as the default', () => {
  assert.deepEqual(resolveBindHosts({ mode: 'local', env: { GENSTUDIO_HOST: ' localhost ' } }), ['127.0.0.1', '::1']);
});

test('an explicit loopback GENSTUDIO_HOST is taken as written', () => {
  assert.deepEqual(resolveBindHosts({ mode: 'local', env: { GENSTUDIO_HOST: '127.0.0.1' } }), ['127.0.0.1']);
  assert.deepEqual(resolveBindHosts({ mode: 'local', env: { GENSTUDIO_HOST: '::1' } }), ['::1']);
  assert.deepEqual(resolveBindHosts({ mode: 'local', env: { GENSTUDIO_HOST: '[::1]' } }), ['::1']);
});

test('a blank GENSTUDIO_HOST counts as unset', () => {
  assert.deepEqual(resolveBindHosts({ mode: 'local', env: { GENSTUDIO_HOST: '  ' } }), ['127.0.0.1', '::1']);
});

test('local mode refuses a GENSTUDIO_HOST beyond loopback, pointing to server mode and a tunnel', () => {
  for (const host of ['0.0.0.0', '::', '[::]', '192.168.1.50', 'fe80::1', 'studio.lan']) {
    assert.throws(
      () => resolveBindHosts({ mode: 'local', env: { GENSTUDIO_HOST: host } }),
      err => /GENSTUDIO_HOST/.test(err.message)
        && /GENSTUDIO_MODE=server/.test(err.message)
        && /SSH/.test(err.message)
        && /Tailscale/.test(err.message),
      host
    );
  }
});

test('server mode binds every interface by default (null = no host given to listen)', () => {
  assert.deepEqual(resolveBindHosts({ mode: 'server', env: {} }), [null]);
});

test('GENSTUDIO_HOST overrides the bind address in server mode, keeping loopback alongside it', () => {
  // The container healthcheck probes loopback. 0.0.0.0 already covers 127.0.0.1
  // (binding both fails on Linux); :: covers both.
  assert.deepEqual(resolveBindHosts({ mode: 'server', env: { GENSTUDIO_HOST: '10.0.0.5' } }), ['10.0.0.5', '127.0.0.1', '::1']);
  assert.deepEqual(resolveBindHosts({ mode: 'server', env: { GENSTUDIO_HOST: '0.0.0.0' } }), ['0.0.0.0', '::1']);
  assert.deepEqual(resolveBindHosts({ mode: 'server', env: { GENSTUDIO_HOST: '[::]' } }), ['::']);
  assert.deepEqual(resolveBindHosts({ mode: 'server', env: { GENSTUDIO_HOST: 'localhost' } }), ['127.0.0.1', '::1']);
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
