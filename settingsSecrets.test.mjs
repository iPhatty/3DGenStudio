// node settingsSecrets.test.mjs
//
// Settings secret handling (settingsSecrets.js): what /api/settings and the MCP
// settings tools mask on the way out, and how a masked object posted back keeps
// the stored keys.
import assert from 'node:assert/strict';
import {
  collectSecretPaths,
  REDACTED_PLACEHOLDER,
  redactSecrets,
  restoreRedactedSecrets,
  validateSettingsPatch
} from './settingsSecrets.js';

let passed = 0;
const queued = [];
function test(name, fn) { queued.push([name, fn]); }

const P = REDACTED_PLACEHOLDER;

test('the placeholder is the one MCP clients already know', () => {
  assert.equal(P, '***redacted***');
});

test('redaction masks secret-keyed values at any depth and leaves the rest alone', () => {
  const settings = {
    apis: {
      openai: { apiKey: 'sk-live-123', imageGeneration: { url: 'https://api.openai.com', headers: { Authorization: 'Bearer {apiKey}' } } },
      tencentcloud: { secretId: 'AKID1', secretKey: 'tc-secret' },
      hitem3d: { accessKey: 'ak', accessToken: 'tok' },
      comfyui: { url: 'http://127.0.0.1', port: '8188' }
    },
    mcp: { enabled: true, token: 'mcp-token' },
    agent: { compatible: { baseUrl: 'http://localhost:1234', apiKey: 'lm-key', images: true } }
  };
  assert.deepEqual(redactSecrets(settings), {
    apis: {
      openai: { apiKey: P, imageGeneration: { url: 'https://api.openai.com', headers: { Authorization: P } } },
      tencentcloud: { secretId: P, secretKey: P },
      hitem3d: { accessKey: 'ak', accessToken: P },
      comfyui: { url: 'http://127.0.0.1', port: '8188' }
    },
    mcp: { enabled: true, token: P },
    agent: { compatible: { baseUrl: 'http://localhost:1234', apiKey: P, images: true } }
  });
});

test('empty secrets stay empty so "is a key set?" checks keep working', () => {
  assert.deepEqual(redactSecrets({ apis: { openai: { apiKey: '' } }, mcp: { token: '' } }), {
    apis: { openai: { apiKey: '' } },
    mcp: { token: '' }
  });
});

test('secrets on array entries are masked too', () => {
  assert.deepEqual(redactSecrets({ custom: [{ id: 1, apiKey: 'k1', url: 'u' }, { id: 2, apiKey: '' }] }), {
    custom: [{ id: 1, apiKey: P, url: 'u' }, { id: 2, apiKey: '' }]
  });
});

test('custom API headers and bodies stored as JSON text are masked inside the text', () => {
  const custom = [
    { id: 1, name: 'A', headers: '{"Authorization":"Bearer sk-custom","Content-Type":"application/json"}', body: '{"prompt":"{prompt}","api_key":"body-key"}' },
    { id: 2, name: 'B', headers: '{\n  "Accept": "image/png"\n}', body: 'not json' }
  ];
  const redacted = redactSecrets({ apis: { custom } }).apis.custom;
  assert.deepEqual(JSON.parse(redacted[0].headers), { Authorization: P, 'Content-Type': 'application/json' });
  assert.deepEqual(JSON.parse(redacted[0].body), { prompt: '{prompt}', api_key: P });
  assert.equal(redacted[1].headers, '{\n  "Accept": "image/png"\n}');
  assert.equal(redacted[1].body, 'not json');
  const raw = JSON.stringify(redacted);
  assert.ok(!raw.includes('sk-custom') && !raw.includes('body-key'));
});

test('redaction does not modify its input', () => {
  const settings = { apis: { openai: { apiKey: 'sk-live-123' } } };
  redactSecrets(settings);
  assert.equal(settings.apis.openai.apiKey, 'sk-live-123');
});

const STORED = {
  apis: {
    openai: { apiKey: 'sk-live-123', imageGeneration: { headers: { Authorization: 'Bearer {apiKey}' } } },
    tripoai: { apiKey: 'tripo-key' },
    comfyui: { url: 'http://127.0.0.1', port: '8188' },
    custom: [
      { id: 11, name: 'A', headers: '{"Authorization":"Bearer sk-custom-a"}', apiKey: 'custom-a' },
      { id: 22, name: 'B', headers: '{\n  "X-Api-Key": "sk-custom-b",\n  "Accept": "image/png"\n}' }
    ]
  },
  mcp: { enabled: true, token: 'mcp-token' },
  agent: { compatible: { baseUrl: '', apiKey: 'lm-key' } }
};

test('posting the full masked object back restores every stored secret', () => {
  assert.deepEqual(restoreRedactedSecrets(redactSecrets(STORED), STORED), STORED);
});

test('a masked object with an unrelated change keeps the keys and applies the change', () => {
  const posted = redactSecrets(STORED);
  posted.apis.comfyui.port = '8190';
  const patch = restoreRedactedSecrets(posted, STORED);
  assert.equal(patch.apis.comfyui.port, '8190');
  assert.equal(patch.apis.openai.apiKey, 'sk-live-123');
  assert.equal(patch.apis.custom[0].headers, '{"Authorization":"Bearer sk-custom-a"}');
});

test('a new value or an empty string is written as given', () => {
  assert.deepEqual(restoreRedactedSecrets({ apis: { openai: { apiKey: 'sk-new' } } }, STORED), { apis: { openai: { apiKey: 'sk-new' } } });
  assert.deepEqual(restoreRedactedSecrets({ apis: { openai: { apiKey: '' } } }, STORED), { apis: { openai: { apiKey: '' } } });
});

test('a placeholder with nothing stored behind it is dropped, never written', () => {
  assert.deepEqual(restoreRedactedSecrets({ apis: { anthropic: { apiKey: P, model: 'x' } } }, STORED), { apis: { anthropic: { model: 'x' } } });
});

test('array entries are matched by id, so reordering or adding custom APIs keeps their keys', () => {
  const [a, b] = redactSecrets(STORED).apis.custom;
  const added = { id: 33, name: 'C', headers: '{"Authorization":"Bearer typed-new"}', apiKey: P };
  const patch = restoreRedactedSecrets({ apis: { custom: [b, added, a] } }, STORED);
  assert.deepEqual(patch.apis.custom, [
    STORED.apis.custom[1],
    { id: 33, name: 'C', headers: '{"Authorization":"Bearer typed-new"}' },
    STORED.apis.custom[0]
  ]);
});

test('array entries without an id are matched by position', () => {
  const stored = { list: [{ token: 't0' }, { token: 't1' }] };
  assert.deepEqual(restoreRedactedSecrets({ list: [{ token: P }, { token: 'changed' }] }, stored), { list: [{ token: 't0' }, { token: 'changed' }] });
});

test('edited JSON text keeps a masked header and takes a typed one', () => {
  const posted = { apis: { custom: [{ id: 22, headers: '{"X-Api-Key":"***redacted***","Accept":"*/*","Authorization":"Bearer new"}' }] } };
  const restored = JSON.parse(restoreRedactedSecrets(posted, STORED).apis.custom[0].headers);
  assert.deepEqual(restored, { 'X-Api-Key': 'sk-custom-b', Accept: '*/*', Authorization: 'Bearer new' });
});

test('restoring does not modify the patch or the stored settings', () => {
  const posted = redactSecrets(STORED);
  const snapshot = JSON.stringify(posted);
  const storedSnapshot = JSON.stringify(STORED);
  restoreRedactedSecrets(posted, STORED);
  assert.equal(JSON.stringify(posted), snapshot);
  assert.equal(JSON.stringify(STORED), storedSnapshot);
});

test('secret-keyed fields in a patch are listed by path (MCP refuses to write them)', () => {
  assert.deepEqual(
    collectSecretPaths({ apis: { openai: { apiKey: '' }, comfyui: { port: '1' }, custom: [{ id: 1, token: 'x' }] }, mcp: { token: P } }),
    ['apis.openai.apiKey', 'apis.custom.0.token', 'mcp.token']
  );
  assert.deepEqual(collectSecretPaths({ apis: { comfyui: { url: 'http://127.0.0.1' } } }), []);
});

test('a settings patch must be a plain JSON object', () => {
  for (const body of [[], [{ apis: {} }], 'apis', null, undefined, 42, true]) {
    assert.ok(validateSettingsPatch(body), `${JSON.stringify(body)} should be refused`);
  }
  assert.equal(validateSettingsPatch({}), null);
  assert.equal(validateSettingsPatch(redactSecrets(STORED)), null);
});

test('prototype keys are refused at any depth, including inside arrays', () => {
  for (const text of [
    '{"__proto__":{"polluted":true}}',
    '{"apis":{"openai":{"constructor":{"prototype":{"x":1}}}}}',
    '{"apis":{"custom":[{"id":1,"prototype":"x"}]}}'
  ]) {
    assert.ok(validateSettingsPatch(JSON.parse(text)), `${text} should be refused`);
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
console.log(`${passed}/${queued.length} settings secrets tests passed`);
