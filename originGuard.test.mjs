// node originGuard.test.mjs
//
// The origin/host guard (originGuard.js): which browser requests may reach the
// API at all, and which origins get CORS headers back.
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import express from 'express';
import { evaluateRequest, mountOriginGuard } from './originGuard.js';

let passed = 0;
const queued = [];
function test(name, fn) { queued.push([name, fn]); }

const LOCAL = { mode: 'local', networkOptIn: false, nodeEnv: 'production', allowedOrigins: '' };

function request(headers = {}, protocol = 'http') {
  return { protocol, headers: { host: 'localhost:3001', ...headers } };
}

test('a non-browser client with no Origin and no Sec-Fetch-Site passes', () => {
  assert.equal(evaluateRequest(request(), LOCAL).allowed, true);
});

test('a foreign Origin is rejected with 403', () => {
  const verdict = evaluateRequest(request({ origin: 'https://evil.example' }), LOCAL);
  assert.equal(verdict.allowed, false);
  assert.equal(verdict.status, 403);
  assert.match(verdict.error, /https:\/\/evil\.example/);
});

test('the request\'s own origin is allowed', () => {
  assert.equal(evaluateRequest(request({ origin: 'http://localhost:3001' }), LOCAL).allowed, true);
});

test('own origin matching ignores case and a default port', () => {
  const req = { protocol: 'https', headers: { host: 'Studio.Example.com', origin: 'https://studio.example.com:443' } };
  assert.equal(evaluateRequest(req, { ...LOCAL, mode: 'server' }).allowed, true);
});

test('the same host on a different scheme or port is not the own origin', () => {
  assert.equal(evaluateRequest(request({ origin: 'https://localhost:3001' }), LOCAL).allowed, false);
  assert.equal(evaluateRequest(request({ origin: 'http://localhost:3002' }), LOCAL).allowed, false);
});

test('behind a TLS proxy the forwarded host and proto make up the own origin', () => {
  const req = {
    protocol: 'http',
    headers: {
      host: 'app:3001',
      origin: 'https://studio.example.com:4443',
      'x-forwarded-proto': 'https',
      'x-forwarded-host': 'studio.example.com',
      'x-forwarded-port': '4443'
    }
  };
  assert.equal(evaluateRequest(req, { ...LOCAL, mode: 'server' }).allowed, true);
});

test('a browser that calls the request same-origin is believed even if a proxy rewrote Host', () => {
  const req = {
    protocol: 'http',
    headers: { host: 'app:3001', origin: 'https://studio.example.com', 'sec-fetch-site': 'same-origin' }
  };
  assert.equal(evaluateRequest(req, { ...LOCAL, mode: 'server' }).allowed, true);
});

test('the PUBLIC_BASE_URL origin is the own origin even when a proxy rewrote Host', () => {
  const req = { protocol: 'http', headers: { host: 'app:3001', origin: 'https://studio.example.com' } };
  const config = { ...LOCAL, mode: 'server', publicBaseUrl: 'https://studio.example.com/' };
  assert.equal(evaluateRequest(req, config).allowed, true);
});

test('the Vite dev origins are allowed outside production', () => {
  for (const nodeEnv of ['development', undefined, '']) {
    const config = { ...LOCAL, nodeEnv };
    assert.equal(evaluateRequest(request({ origin: 'http://localhost:5173' }), config).allowed, true);
    assert.equal(evaluateRequest(request({ origin: 'http://127.0.0.1:5173' }), config).allowed, true);
  }
});

test('the Vite dev origins are rejected in production', () => {
  assert.equal(evaluateRequest(request({ origin: 'http://localhost:5173' }), LOCAL).allowed, false);
  assert.equal(evaluateRequest(request({ origin: 'http://127.0.0.1:5173' }), LOCAL).allowed, false);
});

test('origins listed in GENSTUDIO_ALLOWED_ORIGINS are allowed', () => {
  const config = { ...LOCAL, allowedOrigins: ' http://192.168.1.50:5173 , https://UI.example.com/ ,' };
  assert.equal(evaluateRequest(request({ origin: 'http://192.168.1.50:5173' }), config).allowed, true);
  assert.equal(evaluateRequest(request({ origin: 'https://ui.example.com' }), config).allowed, true);
  assert.equal(evaluateRequest(request({ origin: 'http://192.168.1.50:5174' }), config).allowed, false);
});

test('the literal "null" origin is rejected', () => {
  assert.equal(evaluateRequest(request({ origin: 'null' }), { ...LOCAL, nodeEnv: 'development' }).allowed, false);
});

test('Sec-Fetch-Site: cross-site with no Origin is rejected', () => {
  const verdict = evaluateRequest(request({ 'sec-fetch-site': 'cross-site' }), LOCAL);
  assert.equal(verdict.allowed, false);
  assert.equal(verdict.status, 403);
});

test('Sec-Fetch-Site: cross-site is fine when the Origin is allowed', () => {
  const config = { ...LOCAL, allowedOrigins: 'https://ui.example.com' };
  const req = request({ origin: 'https://ui.example.com', 'sec-fetch-site': 'cross-site' });
  assert.equal(evaluateRequest(req, config).allowed, true);
});

test('a cross-site media load with no Origin passes when the Referer is an allowed origin', () => {
  // <img>/<video> on a UI served from another machine send no Origin, only Referer.
  const config = { ...LOCAL, networkOptIn: true, allowedOrigins: 'http://192.168.1.60:5173' };
  const req = { protocol: 'http', headers: { host: '192.168.1.50:3001', 'sec-fetch-site': 'cross-site', referer: 'http://192.168.1.60:5173/projects/4' } };
  assert.equal(evaluateRequest(req, config).allowed, true);
});

test('a cross-site request with no Origin and a foreign Referer is rejected', () => {
  const req = request({ 'sec-fetch-site': 'cross-site', referer: 'https://evil.example/page' });
  assert.equal(evaluateRequest(req, { ...LOCAL, nodeEnv: 'development' }).allowed, false);
});

test('Sec-Fetch-Site values other than cross-site pass without an Origin', () => {
  for (const site of ['same-origin', 'same-site', 'none', 'SAME-ORIGIN']) {
    assert.equal(evaluateRequest(request({ 'sec-fetch-site': site }), LOCAL).allowed, true, site);
  }
});

test('local mode accepts loopback Host headers on any port', () => {
  for (const host of ['localhost:3001', '127.0.0.1:3917', '[::1]:3001', 'localhost', 'LOCALHOST:3001', '127.0.0.1']) {
    assert.equal(evaluateRequest({ protocol: 'http', headers: { host } }, LOCAL).allowed, true, host);
  }
});

test('local mode rejects any other Host, which is what DNS rebinding looks like', () => {
  for (const host of ['attacker.example:3001', 'localhost.attacker.example', '192.168.1.50:3001', 'evil.localhost:3001', '', '127.0.0.2:3001']) {
    const verdict = evaluateRequest({ protocol: 'http', headers: { host } }, LOCAL);
    assert.equal(verdict.allowed, false, host);
    assert.equal(verdict.status, 403, host);
  }
});

test('a rebinding page is rejected even though its Origin matches its Host', () => {
  const req = { protocol: 'http', headers: { host: 'attacker.example:3001', origin: 'http://attacker.example:3001', 'sec-fetch-site': 'same-origin' } };
  assert.equal(evaluateRequest(req, LOCAL).allowed, false);
});

test('local mode with the network opt-in skips the Host check', () => {
  const req = { protocol: 'http', headers: { host: '192.168.1.50:3001' } };
  assert.equal(evaluateRequest(req, { ...LOCAL, networkOptIn: true }).allowed, true);
});

test('server mode does no Host check', () => {
  const req = { protocol: 'https', headers: { host: 'studio.example.com' } };
  assert.equal(evaluateRequest(req, { ...LOCAL, mode: 'server' }).allowed, true);
});

test('the Origin check still applies with the network opt-in and in server mode', () => {
  const req = { protocol: 'http', headers: { host: '192.168.1.50:3001', origin: 'https://evil.example' } };
  assert.equal(evaluateRequest(req, { ...LOCAL, networkOptIn: true }).allowed, false);
  assert.equal(evaluateRequest(req, { ...LOCAL, mode: 'server' }).allowed, false);
});

// --- mountOriginGuard on a real Express app ---

async function withApp(options, fn) {
  const app = express();
  let handled = 0;
  mountOriginGuard(app, options);
  app.all('/api/thing', (req, res) => {
    handled += 1;
    res.json({ ok: true });
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  try {
    await fn({ port, handledCount: () => handled });
  } finally {
    server.close();
  }
}

function send(port, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/api/thing', method, headers: { host: `localhost:${port}`, ...headers } }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

const PROD_ENV = { NODE_ENV: 'production' };

test('a foreign Origin is answered 403 as { error } and never reaches the handler', () => withApp(
  { mode: 'local', networkOptIn: false, env: PROD_ENV },
  async ({ port, handledCount }) => {
    const res = await send(port, { method: 'POST', headers: { origin: 'https://evil.example' } });
    assert.equal(res.status, 403);
    assert.match(JSON.parse(res.body).error, /evil\.example/);
    assert.equal(res.headers['access-control-allow-origin'], undefined);
    assert.equal(handledCount(), 0);
  }
));

test('a listed origin gets its own origin echoed back, never *', () => withApp(
  { mode: 'local', networkOptIn: false, env: { ...PROD_ENV, GENSTUDIO_ALLOWED_ORIGINS: 'http://192.168.1.50:5173' } },
  async ({ port }) => {
    const res = await send(port, { headers: { origin: 'http://192.168.1.50:5173' } });
    assert.equal(res.status, 200);
    assert.equal(res.headers['access-control-allow-origin'], 'http://192.168.1.50:5173');
    assert.match(res.headers.vary || '', /Origin/i);
  }
));

test('a client with no Origin gets no CORS headers at all', () => withApp(
  { mode: 'local', networkOptIn: false, env: PROD_ENV },
  async ({ port }) => {
    const res = await send(port);
    assert.equal(res.status, 200);
    assert.equal(res.headers['access-control-allow-origin'], undefined);
  }
));

test('a preflight from the dev UI succeeds with the methods and headers the frontend uses', () => withApp(
  { mode: 'local', networkOptIn: false, env: { NODE_ENV: 'development' } },
  async ({ port, handledCount }) => {
    const res = await send(port, {
      method: 'OPTIONS',
      headers: {
        origin: 'http://localhost:5173',
        'access-control-request-method': 'DELETE',
        'access-control-request-headers': 'authorization,content-type,x-genstudio-agent-run'
      }
    });
    assert.equal(res.status, 204);
    assert.equal(res.headers['access-control-allow-origin'], 'http://localhost:5173');
    assert.match(res.headers['access-control-allow-methods'], /DELETE/);
    assert.match(res.headers['access-control-allow-headers'], /authorization/);
    assert.match(res.headers['access-control-allow-headers'], /x-genstudio-agent-run/);
    assert.equal(handledCount(), 0);
  }
));

test('a preflight from a foreign origin is rejected', () => withApp(
  { mode: 'local', networkOptIn: false, env: PROD_ENV },
  async ({ port }) => {
    const res = await send(port, {
      method: 'OPTIONS',
      headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST' }
    });
    assert.equal(res.status, 403);
    assert.equal(res.headers['access-control-allow-origin'], undefined);
  }
));

test('a rebinding Host is rejected in local mode but not in server mode', async () => {
  await withApp({ mode: 'local', networkOptIn: false, env: PROD_ENV }, async ({ port }) => {
    assert.equal((await send(port, { headers: { host: `attacker.example:${port}` } })).status, 403);
    assert.equal((await send(port, { headers: { host: `127.0.0.1:${port}` } })).status, 200);
  });
  await withApp({ mode: 'server', networkOptIn: false, env: PROD_ENV }, async ({ port }) => {
    assert.equal((await send(port, { headers: { host: `attacker.example:${port}` } })).status, 200);
  });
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
console.log(`${passed}/${queued.length} origin guard tests passed`);
