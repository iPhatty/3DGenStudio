// node setupDownload.test.mjs
//
// The Setup Wizard's model downloader (setupDownload.js): new files must hash
// to the manifest's Sha256 and weigh its Bytes before they are put in place,
// across resumed attempts and wizard runs.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import {
  DownloadVerificationError,
  downloadFileWithProgress,
  verifyDownloadedContent
} from './setupDownload.js';

let passed = 0;
const queued = [];
function test(name, fn) { queued.push([name, fn]); }

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const BODY = Buffer.from(Array.from({ length: 64 * 1024 }, (_, i) => (i * 7) % 251));
const EXPECTED = { sha256: sha256(BODY), bytes: BODY.length };

test('matching sha256 and size verify', () => {
  assert.equal(verifyDownloadedContent(EXPECTED, { sha256: EXPECTED.sha256, bytes: EXPECTED.bytes }), null);
});

test('a size mismatch is reported with both sizes', () => {
  const problem = verifyDownloadedContent(EXPECTED, { sha256: null, bytes: 10 });
  assert.match(problem, new RegExp(`${EXPECTED.bytes}`));
  assert.match(problem, /\b10\b/);
});

test('a sha256 mismatch is reported with the expected and actual hash', () => {
  const actual = 'f'.repeat(64);
  const problem = verifyDownloadedContent(EXPECTED, { sha256: actual, bytes: EXPECTED.bytes });
  assert.match(problem, new RegExp(EXPECTED.sha256));
  assert.match(problem, new RegExp(actual));
});

// A tiny Range-aware file server. `dropAfter` closes the first full response
// after that many bytes, like a CDN connection dropping mid-stream.
async function serve(body, { dropAfter } = {}) {
  let dropped = false;
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push(req.headers.range || null);
    const match = /^bytes=(\d+)-$/.exec(req.headers.range || '');
    const start = match ? Number(match[1]) : 0;
    if (start >= body.length && match) {
      res.writeHead(416, { 'Content-Range': `bytes */${body.length}` });
      res.end();
      return;
    }
    const slice = body.subarray(start);
    const headers = { 'Content-Length': slice.length };
    if (match) headers['Content-Range'] = `bytes ${start}-${body.length - 1}/${body.length}`;
    res.writeHead(match ? 206 : 200, headers);
    if (dropAfter != null && !dropped) {
      dropped = true;
      res.write(slice.subarray(0, dropAfter), () => res.destroy());
      return;
    }
    res.end(slice);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/model.safetensors`;
  return { url, requests, close: () => new Promise(resolve => server.close(resolve)) };
}

async function tempDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'setup-download-test-'));
}

const FAST = { retryWaitsMs: [0, 0, 0] };

test('a download that matches the manifest is put in place', async () => {
  const server = await serve(BODY);
  const dir = await tempDir();
  try {
    const dest = path.join(dir, 'model.safetensors');
    await downloadFileWithProgress(server.url, dest, { ...FAST, expected: EXPECTED });
    assert.deepEqual(await fs.readFile(dest), BODY);
    assert.equal(existsSync(`${dest}.part`), false);
  } finally {
    await server.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('a download whose bytes differ fails verification and leaves neither the file nor a .part', async () => {
  const tampered = Buffer.from(BODY);
  tampered[100] ^= 0xff;
  const server = await serve(tampered);
  const dir = await tempDir();
  try {
    const dest = path.join(dir, 'model.safetensors');
    await assert.rejects(
      downloadFileWithProgress(server.url, dest, { ...FAST, expected: EXPECTED }),
      err => err instanceof DownloadVerificationError && err.message.includes(EXPECTED.sha256) && err.message.includes(sha256(tampered))
    );
    assert.equal(existsSync(dest), false);
    assert.equal(existsSync(`${dest}.part`), false);
    assert.equal(server.requests.length, 1, 'a verification failure is not retried');
  } finally {
    await server.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('a connection dropped mid-file resumes and the whole file still verifies', async () => {
  const server = await serve(BODY, { dropAfter: 20000 });
  const dir = await tempDir();
  try {
    const dest = path.join(dir, 'model.safetensors');
    await downloadFileWithProgress(server.url, dest, { ...FAST, expected: EXPECTED });
    assert.deepEqual(await fs.readFile(dest), BODY);
    assert.equal(server.requests.length, 2);
    assert.match(server.requests[1], /^bytes=\d+-$/);
  } finally {
    await server.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('a .part from an earlier wizard run is resumed and verified as a whole', async () => {
  const server = await serve(BODY);
  const dir = await tempDir();
  try {
    const dest = path.join(dir, 'model.safetensors');
    await fs.writeFile(`${dest}.part`, BODY.subarray(0, 30000));
    await downloadFileWithProgress(server.url, dest, { ...FAST, expected: EXPECTED });
    assert.deepEqual(await fs.readFile(dest), BODY);
    assert.deepEqual(server.requests, ['bytes=30000-']);
  } finally {
    await server.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('bad bytes left in a .part by an earlier run are caught, not trusted', async () => {
  const server = await serve(BODY);
  const dir = await tempDir();
  try {
    const dest = path.join(dir, 'model.safetensors');
    await fs.writeFile(`${dest}.part`, Buffer.alloc(30000, 0x41));
    await assert.rejects(
      downloadFileWithProgress(server.url, dest, { ...FAST, expected: EXPECTED }),
      DownloadVerificationError
    );
    assert.equal(existsSync(dest), false);
    assert.equal(existsSync(`${dest}.part`), false);
  } finally {
    await server.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('a .part larger than the manifest size is discarded and the download restarts', async () => {
  const server = await serve(BODY);
  const dir = await tempDir();
  try {
    const dest = path.join(dir, 'model.safetensors');
    await fs.writeFile(`${dest}.part`, Buffer.concat([BODY, Buffer.from('extra')]));
    await downloadFileWithProgress(server.url, dest, { ...FAST, expected: EXPECTED });
    assert.deepEqual(await fs.readFile(dest), BODY);
    assert.deepEqual(server.requests, [null]);
  } finally {
    await server.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('without an expected sha256 and size nothing is downloaded', async () => {
  const server = await serve(BODY);
  const dir = await tempDir();
  try {
    const dest = path.join(dir, 'model.safetensors');
    await assert.rejects(downloadFileWithProgress(server.url, dest, { ...FAST, expected: null }), DownloadVerificationError);
    assert.equal(server.requests.length, 0);
    assert.equal(existsSync(dest), false);
  } finally {
    await server.close();
    await fs.rm(dir, { recursive: true, force: true });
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
console.log(`${passed}/${queued.length} setup download tests passed`);
