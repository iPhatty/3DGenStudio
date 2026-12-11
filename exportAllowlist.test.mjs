// node exportAllowlist.test.mjs
//
// The file-type allowlist for POST /api/export/mesh (exportAllowlist.js):
// which file names the endpoint may write into a caller-chosen folder.
import assert from 'node:assert/strict';
import { checkExportFiles, isAllowedExportFile } from './exportAllowlist.js';

let passed = 0;
const queued = [];
function test(name, fn) { queued.push([name, fn]); }

test('a GLB mesh export is allowed', () => {
  assert.equal(isAllowedExportFile('Knight.glb'), true);
});

test('every file type the export paths and stored assets produce is allowed', () => {
  const names = [
    // Export Mesh dialog / MCP mesh tools: GLB, glTF + buffer, FBX, OBJ + MTL, STL, PLY.
    'Knight.gltf', 'Knight.bin', 'Knight.fbx', 'Knight.obj', 'Knight.mtl', 'Knight.stl', 'Knight.ply',
    // OBJ texture maps, baked maps, stored images and brushes.
    'Knight_albedo.png', 'photo.jpg', 'photo.jpeg', 'sprite.webp', 'anim.gif', 'scan.bmp',
    // Workflows, tree presets, VFX graphs, building documents; motion clips.
    'workflow.json', 'walk.bvh'
  ];
  for (const name of names) assert.equal(isAllowedExportFile(name), true, name);
});

test('other plain raster images an upload can store export too, but SVG does not', () => {
  for (const name of ['scan.tif', 'scan.tiff', 'photo.avif']) assert.equal(isAllowedExportFile(name), true, name);
  // SVG can carry script, and a .svg opened from disk runs it in a browser.
  assert.equal(isAllowedExportFile('logo.svg'), false);
});

test('scripts and executables are rejected', () => {
  for (const ext of ['bat', 'cmd', 'exe', 'lnk', 'ps1', 'vbs', 'js', 'hta', 'scr', 'msi', 'com', 'sh', 'url']) {
    assert.equal(isAllowedExportFile(`evil.${ext}`), false, ext);
  }
});

test('the extension is compared case-insensitively', () => {
  assert.equal(isAllowedExportFile('EVIL.BaT'), false);
  assert.equal(isAllowedExportFile('KNIGHT.GLB'), true);
  assert.equal(isAllowedExportFile('Photo.JpEg'), true);
});

test('only the final extension counts', () => {
  assert.equal(isAllowedExportFile('name.glb.bat'), false);
  assert.equal(isAllowedExportFile('name.bat.glb'), true);
});

test('a name with no extension is rejected', () => {
  assert.equal(isAllowedExportFile('Knight'), false);
  assert.equal(isAllowedExportFile('Knight.'), false);
});

test('dotfiles are rejected, even when named like an allowed type', () => {
  assert.equal(isAllowedExportFile('.bashrc'), false);
  assert.equal(isAllowedExportFile('.glb'), false);
  assert.equal(isAllowedExportFile('.png'), false);
});

test('empty and missing names are rejected', () => {
  assert.equal(isAllowedExportFile(''), false);
  assert.equal(isAllowedExportFile('   '), false);
  assert.equal(isAllowedExportFile(undefined), false);
  assert.equal(isAllowedExportFile(null), false);
});

test('the decision is made on the base name a path would be written as', () => {
  assert.equal(isAllowedExportFile('../../Startup/evil.bat'), false);
  assert.equal(isAllowedExportFile('C:\\Users\\x\\Startup\\evil.bat'), false);
  assert.equal(isAllowedExportFile('sub/dir/Knight.glb'), true);
  assert.equal(isAllowedExportFile('evil.bat/'), false);
});

test('Windows-ignored trailing dots and spaces cannot smuggle an extension through', () => {
  // Windows strips trailing dots and spaces when it creates the file, so
  // "evil.bat." and "evil.bat " land on disk as evil.bat.
  assert.equal(isAllowedExportFile('evil.bat.'), false);
  assert.equal(isAllowedExportFile('evil.bat '), false);
  assert.equal(isAllowedExportFile('evil.bat . .'), false);
});

test('NTFS alternate data streams are rejected', () => {
  // "evil.bat:x.glb" would write a stream named x.glb on evil.bat.
  assert.equal(isAllowedExportFile('evil.bat:x.glb'), false);
  assert.equal(isAllowedExportFile('Knight.glb::$DATA'), false);
});

test('a request of allowed files passes and gets the base names to write', () => {
  assert.deepEqual(
    checkExportFiles(['Knight.obj', 'Knight.mtl', '../maps/Knight_albedo.png']),
    { ok: true, names: ['Knight.obj', 'Knight.mtl', 'Knight_albedo.png'] }
  );
});

test('one disallowed file fails the whole request, naming it', () => {
  const verdict = checkExportFiles(['Knight.glb', 'evil.bat']);
  assert.equal(verdict.ok, false);
  assert.match(verdict.error, /evil\.bat/);
  assert.doesNotMatch(verdict.error, /Knight\.glb/);
});

test('every disallowed file is named', () => {
  const verdict = checkExportFiles(['a.exe', 'Knight.glb', 'b.ps1']);
  assert.equal(verdict.ok, false);
  assert.match(verdict.error, /a\.exe/);
  assert.match(verdict.error, /b\.ps1/);
});

test('a file sent with no name is reported rather than silently skipped', () => {
  const verdict = checkExportFiles(['Knight.glb', '']);
  assert.equal(verdict.ok, false);
  assert.match(verdict.error, /unnamed/i);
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
console.log(`${passed}/${queued.length} export allowlist tests passed`);
