// node mcp/http.test.mjs
//
// Who may call /mcp (mcp/http.js): callers on this machine only, whatever
// settings.mcp.token says.
import assert from 'node:assert/strict';
import process from 'node:process';
import { mountMcp } from './http.js';

let passed = 0;
const queued = [];
function test(name, fn) { queued.push([name, fn]); }

// The mounted handler, driven without a socket so the caller's address can be
// anything. A GET that gets past the caller check is answered 405 (the
// endpoint is POST-only), which is how these tests tell "let in" from "refused"
// without starting an MCP session.
function mountedHandler(settings) {
  let handler;
  const app = { post() {}, get: (path, fn) => { handler = fn; }, delete() {} };
  mountMcp(app, { baseUrl: 'http://127.0.0.1:3001', getSettings: async () => settings, notifyMutation: () => {} });
  return handler;
}

async function call(settings, { remoteAddress, authorization } = {}) {
  const res = {
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
    setHeader() {}
  };
  const req = { method: 'GET', headers: authorization ? { authorization } : {}, socket: { remoteAddress }, query: {} };
  await mountedHandler(settings)(req, res);
  return res.statusCode;
}

const LAN = '192.168.1.77';

test('a caller on another machine is refused', async () => {
  assert.equal(await call({ mcp: { enabled: true } }, { remoteAddress: LAN }), 403);
});

test('a caller on another machine is refused even with settings.mcp.token and its bearer', async () => {
  const settings = { mcp: { enabled: true, token: 'mcp-token' } };
  assert.equal(await call(settings, { remoteAddress: LAN, authorization: 'Bearer mcp-token' }), 403);
  assert.equal(await call(settings, { remoteAddress: 'fe80::1', authorization: 'Bearer mcp-token' }), 403);
});

test('callers on this machine are let in without any token', async () => {
  for (const remoteAddress of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) {
    assert.equal(await call({ mcp: { enabled: true } }, { remoteAddress }), 405, remoteAddress);
  }
});

test('a settings.mcp.token left over from an older install does not lock out local callers', async () => {
  assert.equal(await call({ mcp: { enabled: true, token: 'mcp-token' } }, { remoteAddress: '127.0.0.1' }), 405);
});

test('a disabled MCP server answers 404 to everyone', async () => {
  assert.equal(await call({ mcp: { enabled: false } }, { remoteAddress: '127.0.0.1' }), 404);
  assert.equal(await call({ mcp: { enabled: false } }, { remoteAddress: LAN }), 404);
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
console.log(`${passed}/${queued.length} MCP HTTP access tests passed`);
