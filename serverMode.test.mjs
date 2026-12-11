// node serverMode.test.mjs
//
// Route classification (serverMode.js) as the server-mode gates and the gateway
// see it: a path arrives as the client spelled it, and every layer that acts on
// it (Express routing, express.static, the filesystem) may read it differently.
import assert from 'node:assert/strict';
import process from 'node:process';
import {
  idsInPath,
  isAuthenticationRequired,
  isLocalExecutionDataPath,
  isLocalOnlyPath,
  isRemoteDataPath
} from './serverMode.js';

let passed = 0;
const queued = [];
function test(name, fn) { queued.push([name, fn]); }

test('the JWT gate covers every spelling of an asset or API path', () => {
  for (const path of [
    '/assets/images/secret.png',
    '/assets/%69mages/secret.png',
    '/assets/IMAGES/secret.png',
    '/assets/images%2fsecret.png',
    '/assets/x/..%2fimages/secret.png',
    '/assets/images\\secret.png',
    '/assets/images%5csecret.png',
    '/api/projects',
    '/API/projects',
    '/Api/Projects/3/cards',
    '//api/projects',
    '/api%2fprojects',
    '/WIKI-MEDIA/x.png'
  ]) {
    assert.equal(isAuthenticationRequired(path), true, path);
  }
});

test('the SPA shell, its bundle, /api/health and login stay public', () => {
  for (const path of [
    '/', '/index.html', '/assets/index-DJ9Bu3Jb.js', '/assets/index-abc.css', '/assets', '/assets/',
    '/projects/3/graph', '/favicon.ico', '/licenses/three.txt',
    '/api/health', '/api/health/', '/api/auth/login', '/api/auth/bootstrap', '/API/Health'
  ]) {
    assert.equal(isAuthenticationRequired(path), false, path);
  }
});

test('a public path is public only if every spelling of it is', () => {
  for (const path of [
    '/api/auth/me',
    '/api/projects/..%2fhealth',
    '/api/projects/..%2f..%2findex.html',
    '/api/projects/%2e%2e%2f%2e%2e%2fapi%2fhealth',
    '/api/projects/..%5chealth',
    '/wiki-media/..%2f..%2f'
  ]) {
    assert.equal(isAuthenticationRequired(path), true, path);
  }
});

test('a path that cannot be decoded needs a token', () => {
  for (const path of ['/api/health%', '/assets/%E0%A4%A/broken', '/%zz', '/index.html%']) {
    assert.equal(isAuthenticationRequired(path), true, path);
  }
});

test('anything nested under /assets is gated, so filesystem aliases of a subdirectory are too', () => {
  // Windows resolves 8.3 short names (THUMBN~1 = thumbnails) and NTFS stream
  // suffixes to the same directory; no list of names can enumerate those.
  for (const path of [
    '/assets/THUMBN~1/thumb.png',
    '/assets/images::$INDEX_ALLOCATION/secret.png',
    '/assets/not-yet-listed/file.bin'
  ]) {
    assert.equal(isAuthenticationRequired(path), true, path);
  }
});

test('the local-only guard catches every spelling of a local-only route', () => {
  for (const path of [
    '/api/filesystem/folders',
    '/API/filesystem/folders',
    '/API/settings',
    '/api/settings/',
    '/Api/Setup/config',
    '/api/%73ettings',
    '/api/export%2fmesh',
    '/api\\setup\\download',
    '/api/projects/..%2f..%2fapi%2fsettings',
    '/api/projects/../filesystem/folders',
    '//api/settings',
    '/MCP',
    '/Resources/animations/walk.glb'
  ]) {
    assert.equal(isLocalOnlyPath(path), true, path);
  }
});

test('the local-only guard leaves shared data routes alone', () => {
  for (const path of ['/api/projects', '/API/Projects/3', '/api/motions/library', '/api/health', '/', '/assets/images/a.png']) {
    assert.equal(isLocalOnlyPath(path), false, path);
  }
});

test('a path that cannot be decoded is treated as local-only', () => {
  for (const path of ['/api/settings%', '/API/filesystem/%zz', '/api/projects/%E0%A4%A']) {
    assert.equal(isLocalOnlyPath(path), true, path);
  }
});

test('the gateway forwards shared data routes however they are spelled', () => {
  for (const path of [
    '/api/projects',
    '/api/projects/42/export-plan',
    '/api/motions/library/7',
    '/assets/images/1-2.png',
    '/wiki-media/x.png',
    '/API/projects',
    '/Api/Assets/3/tags',
    '/assets/%69mages/1-2.png',
    '/ASSETS/IMAGES/1-2.png',
    '/assets/images%2f1-2.png',
    '/api\\projects\\3',
    '/Wiki-Media/x.png'
  ]) {
    assert.equal(isRemoteDataPath(path), true, path);
  }
});

test('the gateway keeps local routes local however they are spelled', () => {
  for (const path of [
    '/api/settings',
    '/API/settings',
    '/api/motions/GENERATE',
    '/api/projects/..%2fsettings',
    '/api/projects\\..\\settings',
    '/API/Projects/Import',
    '/api/projects/%69mport/files',
    '/API/Projects/42/Export',
    '/api/assets/42/VFX-EXPORT',
    '/assets/index-abc.js',
    '/api/health',
    '/api/projects/%zz'
  ]) {
    assert.equal(isRemoteDataPath(path), false, path);
  }
});

test('local-execution data routes are recognised however they are spelled', () => {
  for (const path of ['/api/projects/42/export', '/API/Projects/42/Export', '/api/projects/%34%32/export', '/api/assets/42/building-export/', '/api/projects/42/%zz']) {
    assert.equal(isLocalExecutionDataPath(path), true, path);
  }
  for (const path of ['/api/projects/42/export-plan', '/api/assets/42/vfx-export-plan', '/api/projects']) {
    assert.equal(isLocalExecutionDataPath(path), false, path);
  }
});

test('the ownership check reads the record id from every spelling of the path', () => {
  // Express decodes route parameters, so /api/projects/%34%32 IS project 42.
  assert.deepEqual(idsInPath('/api/projects/42/cards', '/api/projects'), [42]);
  assert.deepEqual(idsInPath('/api/projects/%34%32', '/api/projects'), [42]);
  assert.deepEqual(idsInPath('/API/Projects/42', '/api/projects'), [42]);
  assert.deepEqual(idsInPath('/api/projects/7/..%2f42/cards', '/api/projects').sort(), [42, 7]);
  assert.deepEqual(idsInPath('/api/assets/9/tags', '/api/assets'), [9]);
  assert.deepEqual(idsInPath('/api/projects/42/%zz', '/api/projects'), [42]);
});

test('the ownership check reads an id the way the routes do, with Number()', () => {
  for (const segment of ['0x2a', '+42', '42.0', '%2042', '42%20', '4.2e1', '042']) {
    assert.deepEqual(idsInPath(`/api/projects/${segment}/cards`, '/api/projects'), [42], segment);
  }
});

test('paths without a usable record id yield none', () => {
  for (const path of ['/api/projects', '/api/projects/', '/api/projects/import', '/api/projects/42abc', '/api/projects/0', '/api/projects/-3', '/api/assets/9/tags']) {
    assert.deepEqual(idsInPath(path, '/api/projects'), [], path);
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
console.log(`${passed}/${queued.length} server mode classification tests passed`);
