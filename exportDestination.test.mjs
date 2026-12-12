// node exportDestination.test.mjs
//
// Where a write route may put files (exportDestination.js): anywhere the user
// picked for a UI export, only inside the approved folders and never over an
// existing file for a request from the MCP tools.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import {
  approvedExportFolders,
  createBundleFolder,
  defaultExportFolder,
  planExportDestination,
  writeExportFiles
} from './exportDestination.js';

let passed = 0;
const queued = [];
function test(name, fn) { queued.push([name, fn]); }

const LINK_TYPE = process.platform === 'win32' ? 'junction' : 'dir';

// A scratch folder holding an approved folder and a folder outside it.
async function withScratch(fn) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'genstudio-export-')));
  const approved = path.join(root, 'approved');
  const outside = path.join(root, 'outside');
  await fs.mkdir(approved);
  await fs.mkdir(outside);
  try {
    await fn({ root, approved, outside, settings: { mcp: { exportFolders: [approved] } } });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

async function exists(target) {
  return fs.lstat(target).then(() => true, () => false);
}

test('the default approved folder is Documents/3D Gen Studio Exports in the home folder', () => {
  assert.equal(
    defaultExportFolder({ homedir: 'C:\\Users\\me', pathApi: path.win32 }),
    'C:\\Users\\me\\Documents\\3D Gen Studio Exports'
  );
  assert.equal(
    defaultExportFolder({ homedir: '/home/me', pathApi: path.posix }),
    '/home/me/Documents/3D Gen Studio Exports'
  );
});

test('with no settings, an empty list or only unusable entries, the default is the one approved folder', () => {
  const opts = { homedir: '/home/me', pathApi: path.posix };
  const fallback = ['/home/me/Documents/3D Gen Studio Exports'];
  assert.deepEqual(approvedExportFolders(null, opts), fallback);
  assert.deepEqual(approvedExportFolders({}, opts), fallback);
  assert.deepEqual(approvedExportFolders({ mcp: { exportFolders: [] } }, opts), fallback);
  assert.deepEqual(approvedExportFolders({ mcp: { exportFolders: ['', 'relative/dir', 42, null] } }, opts), fallback);
  assert.deepEqual(approvedExportFolders({ mcp: { exportFolders: 'not-a-list' } }, opts), fallback);
});

test('configured approved folders replace the default', () => {
  const opts = { homedir: '/home/me', pathApi: path.posix };
  assert.deepEqual(
    approvedExportFolders({ mcp: { exportFolders: [' /srv/exports ', 'relative', '/tmp/x'] } }, opts),
    ['/srv/exports', '/tmp/x']
  );
});

test('a UI export may target any folder', async () => {
  await withScratch(async ({ outside, settings }) => {
    const plan = await planExportDestination(outside, { fromMcp: false, settings });
    assert.deepEqual(plan, { ok: true, folder: outside, noOverwrite: false });
  });
});

test('an MCP write into an approved folder, or a new subfolder of one, is allowed', async () => {
  await withScratch(async ({ approved, settings }) => {
    assert.deepEqual(
      await planExportDestination(approved, { fromMcp: true, settings }),
      { ok: true, folder: approved, noOverwrite: true }
    );
    assert.deepEqual(
      await planExportDestination(path.join(approved, 'unity', 'props'), { fromMcp: true, settings }),
      { ok: true, folder: path.join(approved, 'unity', 'props'), noOverwrite: true }
    );
  });
});

test('an MCP write outside the approved folders is refused, names them, and creates nothing', async () => {
  await withScratch(async ({ outside, approved, settings }) => {
    const target = path.join(outside, 'new', 'deeper');
    const plan = await planExportDestination(target, { fromMcp: true, settings });
    assert.equal(plan.ok, false);
    assert.equal(plan.status, 403);
    assert.match(plan.error, /approved/);
    assert.ok(plan.error.includes(approved), plan.error);
    assert.equal(await exists(path.join(outside, 'new')), false);
  });
});

test('an MCP write that climbs out with .. is refused', async () => {
  await withScratch(async ({ approved, settings }) => {
    const plan = await planExportDestination(path.join(approved, '..', 'outside'), { fromMcp: true, settings });
    assert.equal(plan.ok, false);
  });
});

test('an MCP write through a link (junction on Windows) inside an approved folder that points outside is refused', async () => {
  await withScratch(async ({ approved, outside, settings }) => {
    await fs.symlink(outside, path.join(approved, 'escape'), LINK_TYPE);
    const direct = await planExportDestination(path.join(approved, 'escape'), { fromMcp: true, settings });
    assert.equal(direct.ok, false);
    const below = await planExportDestination(path.join(approved, 'escape', 'new'), { fromMcp: true, settings });
    assert.equal(below.ok, false);
    assert.equal(await exists(path.join(outside, 'new')), false);
  });
});

test('an approved folder that is itself a link counts as where it points', async () => {
  await withScratch(async ({ root, outside }) => {
    const linked = path.join(root, 'linked');
    await fs.symlink(outside, linked, LINK_TYPE);
    const settings = { mcp: { exportFolders: [linked] } };
    const plan = await planExportDestination(path.join(linked, 'x'), { fromMcp: true, settings });
    assert.deepEqual(plan, { ok: true, folder: path.join(outside, 'x'), noOverwrite: true });
  });
});

test('with no approved folders set, an MCP write goes inside the default folder, which need not exist yet', async () => {
  await withScratch(async ({ root, outside }) => {
    const homedir = path.join(root, 'home');
    const fallback = path.join(homedir, 'Documents', '3D Gen Studio Exports');
    const inside = await planExportDestination(path.join(fallback, 'run1'), { fromMcp: true, settings: {}, homedir });
    assert.deepEqual(inside, { ok: true, folder: path.join(fallback, 'run1'), noOverwrite: true });
    const elsewhere = await planExportDestination(outside, { fromMcp: true, settings: {}, homedir });
    assert.equal(elsewhere.ok, false);
    assert.ok(elsewhere.error.includes(fallback), elsewhere.error);
  });
});

test('the first MCP write into the default folder creates it', async () => {
  await withScratch(async ({ root }) => {
    const homedir = path.join(root, 'home');
    const fallback = path.join(homedir, 'Documents', '3D Gen Studio Exports');
    const destination = await planExportDestination(fallback, { fromMcp: true, settings: null, homedir });
    assert.equal(destination.ok, true, destination.error);
    assert.deepEqual(await writeExportFiles(destination, [file('first.glb', 'x')]), ['first.glb']);
    assert.equal(await fs.readFile(path.join(fallback, 'first.glb'), 'utf8'), 'x');
  });
});

const file = (name, text) => ({ name, buffer: Buffer.from(text) });

async function mcpDestination(folder, settings) {
  const plan = await planExportDestination(folder, { fromMcp: true, settings });
  assert.equal(plan.ok, true, plan.error);
  return plan;
}

test('an MCP write creates the folder and the files', async () => {
  await withScratch(async ({ approved, settings }) => {
    const destination = await mcpDestination(path.join(approved, 'new'), settings);
    assert.deepEqual(await writeExportFiles(destination, [file('a.glb', 'A'), file('b.png', 'B')]), ['a.glb', 'b.png']);
    assert.equal(await fs.readFile(path.join(approved, 'new', 'a.glb'), 'utf8'), 'A');
    assert.equal(await fs.readFile(path.join(approved, 'new', 'b.png'), 'utf8'), 'B');
  });
});

test('a second MCP write with the same name fails with a new name to use, and the original is unchanged', async () => {
  await withScratch(async ({ approved, settings }) => {
    const destination = await mcpDestination(approved, settings);
    await writeExportFiles(destination, [file('knight.glb', 'original')]);
    await assert.rejects(
      writeExportFiles(destination, [file('knight.glb', 'replacement')]),
      err => err.status === 409 && /already exists/.test(err.message) && err.message.includes('knight-2.glb')
    );
    assert.equal(await fs.readFile(path.join(approved, 'knight.glb'), 'utf8'), 'original');
  });
});

test('the suggested name skips names that are taken too', async () => {
  await withScratch(async ({ approved, settings }) => {
    await fs.writeFile(path.join(approved, 'knight.glb'), 'x');
    await fs.writeFile(path.join(approved, 'knight-2.glb'), 'x');
    await assert.rejects(
      writeExportFiles(await mcpDestination(approved, settings), [file('knight.glb', 'y')]),
      err => err.message.includes('knight-3.glb')
    );
  });
});

test('an MCP write where one of several names is taken writes none of them', async () => {
  await withScratch(async ({ approved, settings }) => {
    await fs.writeFile(path.join(approved, 'lod_LOD1.glb'), 'kept');
    await assert.rejects(
      writeExportFiles(await mcpDestination(approved, settings), [file('lod_LOD0.glb', '0'), file('lod_LOD1.glb', '1')]),
      err => err.status === 409 && err.message.includes('lod_LOD1.glb')
    );
    assert.equal(await exists(path.join(approved, 'lod_LOD0.glb')), false);
    assert.equal(await fs.readFile(path.join(approved, 'lod_LOD1.glb'), 'utf8'), 'kept');
  });
});

test('an MCP write never follows a link standing where the file would go', async () => {
  await withScratch(async ({ approved, outside, settings }) => {
    await fs.symlink(outside, path.join(approved, 'evil.glb'), LINK_TYPE);
    await assert.rejects(
      writeExportFiles(await mcpDestination(approved, settings), [file('evil.glb', 'x')]),
      err => err.status === 409
    );
    assert.deepEqual(await fs.readdir(outside), []);
  });
});

test('an MCP write that loses a race for a name removes what it wrote and fails', async () => {
  await withScratch(async ({ approved, settings }) => {
    // Two files of one name in one request: the second exclusive create finds
    // the first, exactly as it would find a file created by someone else.
    await assert.rejects(
      writeExportFiles(await mcpDestination(approved, settings), [file('dup.glb', '1'), file('dup.glb', '2')]),
      err => err.status === 409
    );
    assert.deepEqual(await fs.readdir(approved), []);
  });
});

test('a UI export still overwrites', async () => {
  await withScratch(async ({ outside, settings }) => {
    await fs.writeFile(path.join(outside, 'knight.glb'), 'original');
    const destination = await planExportDestination(outside, { fromMcp: false, settings });
    assert.deepEqual(await writeExportFiles(destination, [file('knight.glb', 'replacement')]), ['knight.glb']);
    assert.equal(await fs.readFile(path.join(outside, 'knight.glb'), 'utf8'), 'replacement');
  });
});

test('an MCP bundle goes into a new folder, and an existing one is refused untouched', async () => {
  await withScratch(async ({ approved, settings }) => {
    const destination = await mcpDestination(path.join(approved, 'projects'), settings);
    const bundleDir = await createBundleFolder(destination, 'Castle');
    assert.equal(bundleDir, path.join(approved, 'projects', 'Castle'));
    assert.deepEqual(await fs.readdir(bundleDir), []);
    await fs.writeFile(path.join(bundleDir, 'Castle.3dgp'), 'original');
    await assert.rejects(
      createBundleFolder(destination, 'Castle'),
      err => err.status === 409 && /already exists/.test(err.message) && err.message.includes('Castle-2')
    );
    assert.equal(await fs.readFile(path.join(bundleDir, 'Castle.3dgp'), 'utf8'), 'original');
  });
});

test('a UI bundle export reuses an existing folder, as before', async () => {
  await withScratch(async ({ outside, settings }) => {
    await fs.mkdir(path.join(outside, 'Castle'));
    const destination = await planExportDestination(outside, { fromMcp: false, settings });
    assert.equal(await createBundleFolder(destination, 'Castle'), path.join(outside, 'Castle'));
  });
});

if (process.platform === 'win32') {
  test('Windows: an MCP write is refused on another drive, a UNC path, or a new folder name Windows would rewrite', async () => {
    await withScratch(async ({ approved, settings }) => {
      const otherDrive = approved.toLowerCase().startsWith('c:') ? 'D:\\exports' : 'C:\\exports';
      for (const target of [
        otherDrive,
        '\\\\server\\share\\exports',
        path.join(approved, '.. '),
        path.join(approved, 'name.'),
        path.join(approved, 'a:b')
      ]) {
        const plan = await planExportDestination(target, { fromMcp: true, settings });
        assert.equal(plan.ok, false, target);
      }
    });
  });

  test('Windows: an MCP write matches the approved folder whatever the case or slash style', async () => {
    await withScratch(async ({ approved, settings }) => {
      const spelled = approved.toUpperCase().replace(/\\/g, '/') + '/Sub';
      const plan = await planExportDestination(spelled, { fromMcp: true, settings });
      assert.equal(plan.ok, true);
      assert.equal(plan.folder.toLowerCase(), path.join(approved, 'Sub').toLowerCase());
    });
  });
}

for (const [name, fn] of queued) {
  try {
    await fn();
    passed += 1;
  } catch (err) {
    console.error(`FAIL ${name}\n`, err);
    process.exitCode = 1;
  }
}
console.log(`${passed}/${queued.length} export destination tests passed`);
