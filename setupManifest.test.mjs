// node setupManifest.test.mjs
//
// The setup manifest gate (setupManifest.js): which files the /api/setup/*
// routes may download or stat, and where they may put them.
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  enumerateManifestFiles,
  expectedContentOf,
  findManifestPinProblems,
  isInside,
  manifestEntryPinProblems,
  matchRequestedFiles,
  planComfySubfolders,
  planSetupFiles
} from './setupManifest.js';

let passed = 0;
const queued = [];
function test(name, fn) { queued.push([name, fn]); }

const VAE = { FileName: 'vae.safetensors', Url: 'https://hf.example/vae.safetensors', Size: 0.3 };
const VAE_TEXTURE = { FileName: 'vae_tex.safetensors', Url: 'https://hf.example/vae_tex.safetensors', Size: 0.2 };
const CLIP_VISION = { FileName: 'clip.safetensors', Url: 'https://hf.example/clip.safetensors', Size: 1.1 };
const Q8 = { FileName: 'model-Q8.gguf', Url: 'https://hf.example/model-Q8.gguf', Size: 8 };
const Q4 = { FileName: 'model-Q4.gguf', Url: 'https://hf.example/model-Q4.gguf', Size: 4, Sha256: 'abc' };

const MANIFEST = {
  ComfyUIPaths: {
    DiffusionModels: 'models/diffusion_models',
    VAE: 'models/vae',
    ClipVision: 'models/clip_vision'
  },
  Models: [
    {
      Name: 'Quality pack',
      DiffusionModels: { Q8, Q4 },
      VAE: [VAE, VAE_TEXTURE],
      Workflows: [{ Name: 'wf', File: 'setup/wf.json' }]
    },
    { Name: '3D pack', ClipVision: CLIP_VISION }
  ],
  OtherWorkflows: []
};

function triples(files) {
  return files.map(f => `${f.relativeDir}|${f.fileName}|${f.url}`).sort();
}

test('enumeration lists every quality, array entry and single entry with its ComfyUIPaths dir', () => {
  assert.deepEqual(triples(enumerateManifestFiles(MANIFEST)), [
    'models/clip_vision|clip.safetensors|https://hf.example/clip.safetensors',
    'models/diffusion_models|model-Q4.gguf|https://hf.example/model-Q4.gguf',
    'models/diffusion_models|model-Q8.gguf|https://hf.example/model-Q8.gguf',
    'models/vae|vae.safetensors|https://hf.example/vae.safetensors',
    'models/vae|vae_tex.safetensors|https://hf.example/vae_tex.safetensors'
  ]);
});

test('enumerated files carry the original manifest entry, extra fields included', () => {
  const q4 = enumerateManifestFiles(MANIFEST).find(f => f.fileName === 'model-Q4.gguf');
  assert.equal(q4.entry, Q4);
  assert.equal(q4.entry.Sha256, 'abc');
  assert.equal(q4.category, 'DiffusionModels');
  assert.equal(q4.quality, 'Q4');
  assert.equal(q4.pack, 'Quality pack');
});

test('categories without a ComfyUIPaths dir and entries missing FileName or Url are skipped', () => {
  const manifest = {
    ComfyUIPaths: { VAE: 'models/vae' },
    Models: [{
      Name: 'p',
      LoRA: [{ FileName: 'lora.safetensors', Url: 'https://hf.example/lora' }],
      VAE: [{ FileName: 'no-url.safetensors' }, { Url: 'https://hf.example/no-name' }, VAE]
    }]
  };
  assert.deepEqual(triples(enumerateManifestFiles(manifest)), [
    'models/vae|vae.safetensors|https://hf.example/vae.safetensors'
  ]);
});

test('an empty or malformed manifest enumerates to nothing', () => {
  assert.deepEqual(enumerateManifestFiles(null), []);
  assert.deepEqual(enumerateManifestFiles({}), []);
  assert.deepEqual(enumerateManifestFiles({ ComfyUIPaths: { VAE: 'models/vae' }, Models: 'nope' }), []);
});

test('the bundled setup.json enumerates the wizard\'s Qwen Image 2.1 Q8 file and its VAE', async () => {
  const { default: manifest } = await import('./setup/setup.json', { with: { type: 'json' } });
  const files = enumerateManifestFiles(manifest);
  const byName = name => files.find(f => f.fileName === name);
  assert.equal(byName('qwen-image-2.1-Q8_0.gguf')?.relativeDir, 'models/diffusion_models');
  assert.equal(byName('qwen_image_2.1_vae_bf16.safetensors')?.relativeDir, 'models/vae');
});

function wizardFile(entry, relativeDir) {
  return { relativeDir, fileName: entry.FileName, url: entry.Url, expectedBytes: 123 };
}

test('a request whose files are all manifest entries matches, keeping each manifest entry', () => {
  const allowed = enumerateManifestFiles(MANIFEST);
  const result = matchRequestedFiles(allowed, [
    wizardFile(Q4, 'models/diffusion_models'),
    wizardFile(VAE_TEXTURE, 'models/vae')
  ]);
  assert.equal(result.ok, true);
  assert.deepEqual(result.files.map(f => f.fileName), ['model-Q4.gguf', 'vae_tex.safetensors']);
  assert.equal(result.files[0].entry, Q4);
  assert.equal(result.files[0].expectedBytes, 123);
});

for (const [field, value] of [
  ['url', 'https://attacker.example/model-Q4.gguf'],
  ['fileName', 'x.bat'],
  ['relativeDir', 'models/vae'],
  ['relativeDir', 'models/diffusion_models/../../../Startup'],
  ['relativeDir', 'C:/Users/me/AppData/Roaming/Microsoft/Windows/Start Menu/Programs/Startup'],
  ['relativeDir', 'D:models/diffusion_models']
]) {
  test(`a file with a ${field} not in the manifest (${value}) rejects the whole request`, () => {
    const allowed = enumerateManifestFiles(MANIFEST);
    const result = matchRequestedFiles(allowed, [
      wizardFile(VAE, 'models/vae'),
      { ...wizardFile(Q4, 'models/diffusion_models'), [field]: value }
    ]);
    assert.equal(result.ok, false);
    assert.deepEqual(result.rejected.map(r => r.index), [1]);
    assert.equal(result.rejected[0][field], value);
  });
}

test('non-string and missing fields never match', () => {
  const allowed = enumerateManifestFiles(MANIFEST);
  const result = matchRequestedFiles(allowed, [
    null,
    'models/vae/vae.safetensors',
    { relativeDir: ['models/vae'], fileName: 'vae.safetensors', url: VAE.Url },
    { fileName: 'vae.safetensors', url: VAE.Url }
  ]);
  assert.equal(result.ok, false);
  assert.deepEqual(result.rejected.map(r => r.index), [0, 1, 2, 3]);
});

test('an empty request matches with no files', () => {
  assert.deepEqual(matchRequestedFiles(enumerateManifestFiles(MANIFEST), []), { ok: true, files: [] });
});

test('isInside accepts descendants and rejects the root itself, siblings and .. escapes (POSIX)', () => {
  const p = path.posix;
  assert.equal(isInside('/comfy/models', '/comfy/models/vae/x.safetensors', p), true);
  assert.equal(isInside('/comfy/models/', '/comfy/models/vae', p), true);
  assert.equal(isInside('/comfy/models', '/comfy/models', p), false);
  assert.equal(isInside('/comfy/models', '/comfy/models-evil/x', p), false);
  assert.equal(isInside('/comfy/models', '/comfy/models/vae/../../custom_nodes/x.py', p), false);
  assert.equal(isInside('/comfy/models', '/etc/passwd', p), false);
  assert.equal(isInside('/comfy/models', '/comfy/models/..', p), false);
});

test('isInside on Windows ignores case, accepts either separator, and rejects other drives', () => {
  const w = path.win32;
  assert.equal(isInside('C:\\ComfyUI\\models', 'c:/comfyui/MODELS/vae/x.safetensors', w), true);
  assert.equal(isInside('C:/ComfyUI/models', 'C:\\ComfyUI\\models\\vae', w), true);
  assert.equal(isInside('C:\\ComfyUI\\models', 'C:\\ComfyUI\\models\\..\\..\\Users\\me\\Startup\\x.bat', w), false);
  assert.equal(isInside('C:\\ComfyUI\\models', 'D:\\ComfyUI\\models\\vae', w), false);
  assert.equal(isInside('C:\\ComfyUI\\models', 'C:\\ComfyUI\\models-evil\\x', w), false);
  assert.equal(isInside('C:\\ComfyUI\\models', '\\\\server\\share\\x', w), false);
  assert.equal(isInside('C:\\ComfyUI\\models', 'C:\\ComfyUI\\MODELS', w), false);
});

test('isInside rejects empty or non-string paths', () => {
  assert.equal(isInside('', '/x', path.posix), false);
  assert.equal(isInside('/comfy/models', '', path.posix), false);
  assert.equal(isInside(null, '/comfy/models/x', path.posix), false);
});

const W = path.win32;

test('planned downloads land under <comfyPath>/models when no models folder is set', () => {
  const plan = planSetupFiles(MANIFEST, {
    comfyPath: 'C:\\ComfyUI',
    modelsPath: '',
    files: [wizardFile(Q8, 'models/diffusion_models'), wizardFile(CLIP_VISION, 'models/clip_vision')]
  }, W);
  assert.equal(plan.ok, true);
  assert.deepEqual(plan.files.map(f => f.destinationPath), [
    'C:\\ComfyUI\\models\\diffusion_models\\model-Q8.gguf',
    'C:\\ComfyUI\\models\\clip_vision\\clip.safetensors'
  ]);
  assert.equal(plan.files[0].entry, Q8);
});

test('planned downloads land under a custom models folder when one is set', () => {
  const plan = planSetupFiles(MANIFEST, {
    comfyPath: 'C:\\ComfyUI',
    modelsPath: 'E:\\AI Models',
    files: [wizardFile(VAE, 'models/vae')]
  }, W);
  assert.equal(plan.ok, true);
  assert.equal(plan.files[0].destinationPath, 'E:\\AI Models\\vae\\vae.safetensors');
});

test('a file not in the manifest fails the plan with a 400 error naming it', () => {
  const plan = planSetupFiles(MANIFEST, {
    comfyPath: 'C:\\ComfyUI',
    files: [
      wizardFile(VAE, 'models/vae'),
      { relativeDir: '../../AppData/Roaming/Microsoft/Windows/Start Menu/Programs/Startup', fileName: 'x.bat', url: 'https://attacker.example/x.bat' }
    ]
  }, W);
  assert.equal(plan.ok, false);
  assert.equal(plan.status, 400);
  assert.match(plan.error, /x\.bat/);
  assert.doesNotMatch(plan.error, /vae\.safetensors/);
});

test('a manifest entry whose dir climbs out of the models folder is refused', () => {
  const manifest = { ...MANIFEST, ComfyUIPaths: { ...MANIFEST.ComfyUIPaths, VAE: 'models/../custom_nodes' } };
  const plan = planSetupFiles(manifest, {
    comfyPath: 'C:\\ComfyUI',
    files: [wizardFile(VAE, 'models/../custom_nodes')]
  }, W);
  assert.equal(plan.ok, false);
  assert.equal(plan.status, 400);
  assert.match(plan.error, /models folder/);
});

test('with a custom models folder, a manifest dir outside "models/" is refused rather than written under comfyPath', () => {
  const manifest = { ...MANIFEST, ComfyUIPaths: { ...MANIFEST.ComfyUIPaths, VAE: 'custom_nodes/vae' } };
  const plan = planSetupFiles(manifest, {
    comfyPath: 'C:\\ComfyUI',
    modelsPath: 'E:\\AI Models',
    files: [wizardFile(VAE, 'custom_nodes/vae')]
  }, W);
  assert.equal(plan.ok, false);
  assert.equal(plan.status, 400);
});

test('a manifest file name that climbs out of its dir is refused', () => {
  const evil = { FileName: '../../../x.bat', Url: 'https://hf.example/x.bat' };
  const manifest = { ...MANIFEST, Models: [{ Name: 'evil', VAE: [evil] }] };
  const plan = planSetupFiles(manifest, { comfyPath: '/srv/comfy', files: [wizardFile(evil, 'models/vae')] }, path.posix);
  assert.equal(plan.ok, false);
  assert.equal(plan.status, 400);
});

test('the 400 error caps how much of each offending value it echoes back', () => {
  const plan = planSetupFiles(MANIFEST, {
    comfyPath: '/srv/comfy',
    files: [{ relativeDir: 'models/vae', fileName: 'a'.repeat(5000), url: VAE.Url }]
  }, path.posix);
  assert.equal(plan.ok, false);
  assert.ok(plan.error.length < 600, `error was ${plan.error.length} chars`);
});

test('planned subfolders are the ComfyUIPaths dirs, resolved under the models folder', () => {
  const plan = planComfySubfolders(MANIFEST, { comfyPath: 'C:\\ComfyUI', modelsPath: 'E:\\AI Models' }, W);
  assert.equal(plan.ok, true);
  assert.deepEqual(plan.folders, [
    { relativePath: 'models/diffusion_models', target: 'E:\\AI Models\\diffusion_models' },
    { relativePath: 'models/vae', target: 'E:\\AI Models\\vae' },
    { relativePath: 'models/clip_vision', target: 'E:\\AI Models\\clip_vision' }
  ]);
});

test('a ComfyUIPaths dir outside the models folder fails the subfolder plan', () => {
  const manifest = { ComfyUIPaths: { VAE: 'models/vae', Evil: 'models/../../Startup' } };
  const plan = planComfySubfolders(manifest, { comfyPath: 'C:\\ComfyUI' }, W);
  assert.equal(plan.ok, false);
  assert.equal(plan.status, 400);
  assert.match(plan.error, /Startup/);
});

const COMMIT = '2c31ccd392b367a6637841a143813320a02dff55';
const SHA256 = '053e2cf11059e9f5091c03853025b18bc64d18fff4426b1a17da09ed29cc09c9';
const PINNED = {
  FileName: 'qwen-image-2.1-Q2_K.gguf',
  Url: `https://huggingface.co/unsloth/Qwen-Image-2.1-GGUF/resolve/${COMMIT}/qwen-image-2.1-Q2_K.gguf?download=true`,
  Size: 2.5,
  Sha256: SHA256,
  Bytes: 2466137824
};

test('a pinned entry with a sha256 and exact bytes has no pin problems', () => {
  assert.deepEqual(manifestEntryPinProblems(PINNED), []);
});

test('an entry without Sha256 or Bytes is reported for both', () => {
  const { Sha256: _sha, Bytes: _bytes, ...bare } = PINNED;
  const problems = manifestEntryPinProblems(bare);
  assert.equal(problems.length, 2);
  assert.match(problems[0], /Sha256/);
  assert.match(problems[1], /Bytes/);
});

test('a malformed sha256 is reported: wrong length, uppercase, non-hex', () => {
  for (const Sha256 of ['abc', SHA256.toUpperCase(), `${SHA256.slice(0, 63)}g`, `${SHA256}0`]) {
    const problems = manifestEntryPinProblems({ ...PINNED, Sha256 });
    assert.equal(problems.length, 1, Sha256);
    assert.match(problems[0], /Sha256/);
  }
});

test('Bytes must be a positive integer', () => {
  for (const Bytes of [0, -1, 1.5, '2466137824', null]) {
    const problems = manifestEntryPinProblems({ ...PINNED, Bytes });
    assert.equal(problems.length, 1, String(Bytes));
    assert.match(problems[0], /Bytes/);
  }
});

test('a Url on a moving branch is reported, a Url on a 40-hex commit is not', () => {
  for (const Url of [
    'https://huggingface.co/unsloth/Qwen-Image-2.1-GGUF/resolve/main/qwen-image-2.1-Q2_K.gguf?download=true',
    'https://www.modelscope.ai/models/Yibo-Zhang/UltraTex/resolve/master/flux2/decoder.pt?view=false',
    `https://huggingface.co/unsloth/Qwen-Image-2.1-GGUF/resolve/${COMMIT.slice(0, 39)}/x.gguf`,
    `https://huggingface.co/unsloth/Qwen-Image-2.1-GGUF/blob/${COMMIT}/x.gguf`
  ]) {
    const problems = manifestEntryPinProblems({ ...PINNED, Url });
    assert.equal(problems.length, 1, Url);
    assert.match(problems[0], /commit/);
  }
  assert.deepEqual(manifestEntryPinProblems({
    ...PINNED,
    Url: `https://www.modelscope.ai/models/Yibo-Zhang/UltraTex/resolve/${COMMIT}/flux2/decoder.pt?view=false`
  }), []);
});

test('the manifest pin check names each offending file with its pack and folder', () => {
  const manifest = {
    ComfyUIPaths: { DiffusionModels: 'models/diffusion_models', VAE: 'models/vae' },
    Models: [{ Name: 'Qwen', DiffusionModels: { Q2: PINNED }, VAE: [{ ...PINNED, FileName: 'vae.safetensors', Sha256: undefined }] }]
  };
  const offenders = findManifestPinProblems(manifest);
  assert.equal(offenders.length, 1);
  assert.equal(offenders[0].pack, 'Qwen');
  assert.equal(offenders[0].relativeDir, 'models/vae');
  assert.equal(offenders[0].fileName, 'vae.safetensors');
  assert.match(offenders[0].problems.join(' '), /Sha256/);
});

test('expected content comes from Sha256 and Bytes, or is null when either is unusable', () => {
  assert.deepEqual(expectedContentOf(PINNED), { sha256: SHA256, bytes: 2466137824 });
  assert.equal(expectedContentOf({ ...PINNED, Sha256: 'abc' }), null);
  assert.equal(expectedContentOf({ ...PINNED, Bytes: undefined }), null);
  assert.equal(expectedContentOf(undefined), null);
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
console.log(`${passed}/${queued.length} setup manifest tests passed`);
