// node mcp/client.test.mjs
//
// The MCP REST client (mcp/client.js) marks every request it makes as coming
// from MCP, which is what the backend's agent write rules key on
// (exportDestination.js).
import assert from 'node:assert/strict';
import http from 'node:http';
import process from 'node:process';
import { createApiClient } from './client.js';
import { MCP_REQUEST_HEADER } from '../exportDestination.js';

let passed = 0;
const queued = [];
function test(name, fn) { queued.push([name, fn]); }

// A backend that records the marker of every request and answers each kind.
async function withBackend(fn) {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push(`${req.method} ${req.url} ${req.headers[MCP_REQUEST_HEADER] ?? '(none)'}`);
    req.resume();
    req.on('end', () => {
      if (req.url.startsWith('/api/sse')) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end('data: {"type":"done"}\n\n');
      } else if (req.url.startsWith('/assets/')) {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        res.end('bytes');
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{}');
      }
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    await fn(createApiClient(`http://127.0.0.1:${server.address().port}`), seen);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

test('every kind of request the MCP client makes carries the MCP marker', async () => {
  await withBackend(async (api, seen) => {
    await api.apiJson('GET', '/settings');
    await api.apiJson('POST', '/settings', { body: { a: 1 } });
    const form = new FormData();
    form.append('folder', 'C:\\x');
    await api.apiForm('POST', '/export/mesh', form);
    await api.apiFormSse('/sse/form', new FormData());
    await api.apiJsonSse('/sse/json', {});
    await api.fetchAssetBuffer('meshes/x.glb');
    const events = await new Promise(resolve => {
      const sub = api.subscribeSse('/sse/events', () => { sub.close(); resolve(true); });
    });
    assert.equal(events, true);

    assert.equal(seen.length, 7, seen.join('\n'));
    for (const line of seen) assert.ok(line.endsWith(' 1'), line);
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
console.log(`${passed}/${queued.length} MCP client tests passed`);
