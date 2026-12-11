// node mcp/annotations.test.mjs
//
// No MCP tool that writes files to disk tells clients it is read-only: a
// client may run a readOnlyHint tool without asking the user.
import assert from 'node:assert/strict';
import process from 'node:process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildMcpServer } from './index.js';

let passed = 0;
const queued = [];
function test(name, fn) { queued.push([name, fn]); }

async function listTools() {
  const server = buildMcpServer({ baseUrl: 'http://127.0.0.1:9' });
  const client = new Client({ name: 'annotations-test', version: '0' });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  await client.connect(clientSide);
  try {
    return (await client.listTools()).tools;
  } finally {
    await client.close();
    await server.close();
  }
}

// Tools that write into a folder they are given. import_project also takes a
// folder, but only reads it.
const FOLDER_WRITERS = ['download_asset', 'export_mesh', 'export_project'];

test('every tool that writes files to a folder is not annotated read-only', async () => {
  const tools = await listTools();
  const writers = tools.filter(tool =>
    FOLDER_WRITERS.includes(tool.name) || Object.hasOwn(tool.inputSchema?.properties || {}, 'targetFolder'));
  const names = writers.map(tool => tool.name).sort();
  assert.deepEqual(names, [
    'bake_mesh_maps', 'convert_mesh_fbx', 'download_asset', 'export_mesh', 'export_project',
    'generate_collision', 'generate_lods', 'run_mesh_tool'
  ]);
  for (const tool of writers) {
    assert.notEqual(tool.annotations?.readOnlyHint, true, `${tool.name} is annotated read-only`);
  }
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
console.log(`${passed}/${queued.length} MCP annotation tests passed`);
