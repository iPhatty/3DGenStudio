// node mcp/settings.test.mjs
//
// What the MCP settings tools may write (mcp/tools/settings.js), through the
// real registered handlers against a fake backend.
import assert from 'node:assert/strict';
import process from 'node:process';
import { registerSettingsTools } from './tools/settings.js';

let passed = 0;
const queued = [];
function test(name, fn) { queued.push([name, fn]); }

function setup() {
  const posted = [];
  const api = {
    async apiJson(method, apiPath, { body } = {}) {
      if (method === 'POST' && apiPath === '/settings') {
        posted.push(body);
        return body;
      }
      return {};
    }
  };
  const tools = {};
  registerSettingsTools({ registerTool: (name, def, handler) => { tools[name] = handler; } }, { api });
  return { tools, posted };
}

const textOf = result => result.content.map(part => part.text).join('\n');

test('update_settings refuses to change the approved export folders, and posts nothing', async () => {
  const { tools, posted } = setup();
  const result = await tools.update_settings({ settings: { mcp: { exportFolders: ['C:\\Windows'] } } });
  assert.equal(result.isError, true);
  assert.match(textOf(result), /mcp\.exportFolders/);
  assert.deepEqual(posted, []);
});

test('update_settings refuses an emptied approved-folder list too', async () => {
  const { tools, posted } = setup();
  const result = await tools.update_settings({ settings: { mcp: { exportFolders: [] }, comfyui: { url: 'x' } } });
  assert.equal(result.isError, true);
  assert.deepEqual(posted, []);
});

test('update_settings still writes other MCP settings', async () => {
  const { tools, posted } = setup();
  const result = await tools.update_settings({ settings: { mcp: { tools: 'graph' } } });
  assert.equal(result.isError, undefined);
  assert.deepEqual(posted, [{ mcp: { tools: 'graph' } }]);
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
console.log(`${passed}/${queued.length} MCP settings tests passed`);
