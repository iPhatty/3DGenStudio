// node pathContainment.test.mjs
//
// Whether one path lies inside another (pathContainment.js): lexically, with
// each platform's rules, and on disk, after symlinks and junctions.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { isInside, isWithin, resolveRealPath } from './pathContainment.js';

let passed = 0;
const queued = [];
function test(name, fn) { queued.push([name, fn]); }

const LINK_TYPE = process.platform === 'win32' ? 'junction' : 'dir';

async function tempDir() {
  return fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'genstudio-contain-')));
}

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

test('isWithin accepts the root itself as well as its descendants', () => {
  const p = path.posix;
  assert.equal(isWithin('/exports', '/exports', p), true);
  assert.equal(isWithin('/exports/', '/exports', p), true);
  assert.equal(isWithin('/exports', '/exports/a/b', p), true);
  assert.equal(isWithin('/exports', '/exports/a/../../etc', p), false);
  assert.equal(isWithin('/exports', '/exports-evil', p), false);
  assert.equal(isWithin('', '/exports', p), false);
});

test('isWithin on Windows: case, both slash styles, other drives and UNC paths', () => {
  const w = path.win32;
  assert.equal(isWithin('C:\\Users\\me\\Exports', 'c:/users/ME/exports', w), true);
  assert.equal(isWithin('C:/Users/me/Exports', 'C:\\Users\\me\\Exports\\Unity', w), true);
  assert.equal(isWithin('C:\\Users\\me\\Exports', 'C:\\Users\\me\\Exports\\..\\AppData', w), false);
  assert.equal(isWithin('C:\\Users\\me\\Exports', 'D:\\Users\\me\\Exports', w), false);
  assert.equal(isWithin('C:\\Users\\me\\Exports', '\\\\server\\share\\Exports', w), false);
  assert.equal(isWithin('\\\\server\\share\\Exports', '\\\\SERVER\\share\\exports\\x', w), true);
  assert.equal(isWithin('\\\\server\\share\\Exports', '\\\\server\\other\\Exports', w), false);
});

test('resolveRealPath returns the real path of an existing folder', async () => {
  const root = await tempDir();
  try {
    assert.equal(await resolveRealPath(root), root);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('resolveRealPath keeps the missing tail of a path under its deepest existing folder', async () => {
  const root = await tempDir();
  try {
    assert.equal(await resolveRealPath(path.join(root, 'a', 'b')), path.join(root, 'a', 'b'));
    assert.equal(await resolveRealPath(path.join(root, 'a', '..', 'c')), path.join(root, 'c'));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('resolveRealPath follows a link (junction on Windows) to where it really points', async () => {
  const root = await tempDir();
  try {
    await fs.mkdir(path.join(root, 'outside'));
    await fs.mkdir(path.join(root, 'approved'));
    await fs.symlink(path.join(root, 'outside'), path.join(root, 'approved', 'link'), LINK_TYPE);
    const real = await resolveRealPath(path.join(root, 'approved', 'link', 'new'));
    assert.equal(real, path.join(root, 'outside', 'new'));
    assert.equal(isWithin(path.join(root, 'approved'), real), false);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('resolveRealPath refuses (null) a path through a dangling link', async () => {
  const root = await tempDir();
  try {
    await fs.mkdir(path.join(root, 'gone'));
    await fs.symlink(path.join(root, 'gone'), path.join(root, 'link'), LINK_TYPE);
    await fs.rm(path.join(root, 'gone'), { recursive: true });
    assert.equal(await resolveRealPath(path.join(root, 'link', 'x')), null);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('resolveRealPath refuses (null) a path through a file', async () => {
  const root = await tempDir();
  try {
    await fs.writeFile(path.join(root, 'file.txt'), 'x');
    assert.equal(await resolveRealPath(path.join(root, 'file.txt', 'x')), null);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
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
console.log(`${passed}/${queued.length} path containment tests passed`);
