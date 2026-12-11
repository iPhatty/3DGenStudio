// node tools/setup-manifest-pins.test.mjs
//
// Helpers behind tools/refresh-setup-manifest.mjs: which provider API answers
// for a model URL, how a URL is pinned to a commit, and how setup/setup.json is
// rewritten in place without disturbing its hand-made layout.
import assert from 'node:assert/strict';
import process from 'node:process';
import { pinUrl, providerForUrl, rewriteManifestText } from './setup-manifest-pins.mjs';

let passed = 0;
const queued = [];
function test(name, fn) { queued.push([name, fn]); }

const COMMIT = '2c31ccd392b367a6637841a143813320a02dff55';
const SHA256 = '053e2cf11059e9f5091c03853025b18bc64d18fff4426b1a17da09ed29cc09c9';
const HF_URL = 'https://huggingface.co/Comfy-Org/Qwen-Image-2.1/resolve/main/vae/qwen_image_2.1_vae_bf16.safetensors?download=true';
const MS_URL = 'https://www.modelscope.ai/models/Yibo-Zhang/UltraTex/resolve/master/flux2/decoder.pt?view=false';

test('a huggingface.co resolve URL maps to the Hugging Face API, branch main', () => {
  assert.deepEqual(providerForUrl(HF_URL), {
    provider: 'huggingface',
    repo: 'Comfy-Org/Qwen-Image-2.1',
    branch: 'main',
    filePath: 'vae/qwen_image_2.1_vae_bf16.safetensors'
  });
});

test('a www.modelscope.ai resolve URL maps to the ModelScope API, branch master', () => {
  assert.deepEqual(providerForUrl(MS_URL), {
    provider: 'modelscope',
    repo: 'Yibo-Zhang/UltraTex',
    branch: 'master',
    filePath: 'flux2/decoder.pt'
  });
});

test('an already pinned URL refreshes from its provider\'s default branch', () => {
  assert.equal(providerForUrl(pinUrl(HF_URL, COMMIT)).branch, 'main');
  assert.equal(providerForUrl(pinUrl(MS_URL, COMMIT)).branch, 'master');
});

test('a named branch or tag other than the default is kept', () => {
  const url = 'https://huggingface.co/owner/repo/resolve/v1.0/model.safetensors';
  assert.equal(providerForUrl(url).branch, 'v1.0');
});

test('percent-encoded path segments are decoded for the API', () => {
  const url = 'https://huggingface.co/owner/repo/resolve/main/sub%20dir/model%2B1.safetensors';
  assert.equal(providerForUrl(url).filePath, 'sub dir/model+1.safetensors');
});

test('unknown hosts and shapes are not guessed', () => {
  for (const url of [
    'https://example.com/owner/repo/resolve/main/model.safetensors',
    'https://hf-mirror.com/owner/repo/resolve/main/model.safetensors',
    'http://huggingface.co/owner/repo/resolve/main/model.safetensors',
    'https://huggingface.co/datasets/owner/repo/resolve/main/data.bin',
    'https://huggingface.co/owner/repo/blob/main/model.safetensors',
    'https://modelscope.cn/models/owner/repo/resolve/master/model.pt',
    'https://huggingface.co/owner/repo/resolve/main/',
    'not a url'
  ]) {
    assert.equal(providerForUrl(url), null, url);
  }
});

test('pinning swaps only the revision segment and keeps the query string', () => {
  assert.equal(
    pinUrl(HF_URL, COMMIT),
    `https://huggingface.co/Comfy-Org/Qwen-Image-2.1/resolve/${COMMIT}/vae/qwen_image_2.1_vae_bf16.safetensors?download=true`
  );
  assert.equal(
    pinUrl(MS_URL, COMMIT),
    `https://www.modelscope.ai/models/Yibo-Zhang/UltraTex/resolve/${COMMIT}/flux2/decoder.pt?view=false`
  );
});

const LAYOUT = [
  '{',
  '\t"VAE":         [{ "FileName": "vae.safetensors",       "Url": "' + HF_URL + '",       "Size": 0.7 }],',
  '\t"Other": { "Name": "untouched" }',
  '}'
].join('\r\n');

test('rewriting adds Sha256 and Bytes after the existing fields and keeps the layout', () => {
  const out = rewriteManifestText(LAYOUT, entry => ({ Url: pinUrl(entry.Url, COMMIT), Sha256: SHA256, Bytes: 123 }));
  assert.equal(out, [
    '{',
    '\t"VAE":         [{ "FileName": "vae.safetensors",       "Url": "' + pinUrl(HF_URL, COMMIT) + '",       "Size": 0.7, "Sha256": "' + SHA256 + '", "Bytes": 123 }],',
    '\t"Other": { "Name": "untouched" }',
    '}'
  ].join('\r\n'));
});

test('rewriting again with the same values changes nothing', () => {
  const update = entry => ({ Url: pinUrl(entry.Url, COMMIT), Sha256: SHA256, Bytes: 123 });
  const once = rewriteManifestText(LAYOUT, update);
  assert.equal(rewriteManifestText(once, update), once);
});

test('rewriting replaces existing Sha256 and Bytes in place', () => {
  const once = rewriteManifestText(LAYOUT, entry => ({ Url: pinUrl(entry.Url, COMMIT), Sha256: SHA256, Bytes: 123 }));
  const other = 'f'.repeat(64);
  const twice = rewriteManifestText(once, () => ({ Sha256: other, Bytes: 456 }));
  assert.equal(twice, once.replace(SHA256, other).replace('"Bytes": 123', '"Bytes": 456'));
  assert.deepEqual(JSON.parse(twice).VAE[0], {
    FileName: 'vae.safetensors', Url: pinUrl(HF_URL, COMMIT), Size: 0.7, Sha256: other, Bytes: 456
  });
});

test('an entry the update skips is left byte-for-byte alone', () => {
  assert.equal(rewriteManifestText(LAYOUT, () => null), LAYOUT);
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
console.log(`${passed}/${queued.length} setup manifest pin tests passed`);
