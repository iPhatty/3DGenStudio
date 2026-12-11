// Where a route that writes into a caller-chosen folder may write, and how.
//
// POST /api/export/mesh and the bundle exports (/api/projects/:id/export,
// /api/assets/:id/vfx-export, /api/assets/:id/building-export) write wherever
// they are told. For the UI that is the point: the user picked the folder, and
// an export into it overwrites, as it always has. For an AI agent driving the
// app through MCP it is not: the agent chose the path itself. So a write the
// MCP tools ask for:
//   * lands inside one of the approved folders (settings.mcp.exportFolders, or
//     <home>/Documents/3D Gen Studio Exports when none are set), checked on the
//     real path, after symlinks and junctions, before anything touches the disk;
//   * never replaces an existing file: files are created exclusively ("wx"), and
//     a bundle goes into a folder that must not exist yet.
//
// HOW A REQUEST IS KNOWN TO COME FROM MCP. Every MCP tool reaches the backend
// through mcp/client.js, for both the /mcp mount and the stdio bridge, and that
// client sets MCP_REQUEST_HEADER on every request it makes; the tools cannot
// drop it, so a new tool that writes through these routes is covered without
// doing anything. The UI never sends it. Local callers are trusted
// (docs/adr/0001-local-install-is-loopback-only.md), so the marker only has to
// be reliable for MCP's own traffic. A NEW route that writes into a folder from
// the request must run planExportDestination too.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { isWithin, resolveRealPath } from './pathContainment.js';

export const MCP_REQUEST_HEADER = 'x-genstudio-mcp';

export function isMcpRequest(req) {
  return req?.get?.(MCP_REQUEST_HEADER) === '1';
}

export function defaultExportFolder({ homedir = os.homedir(), pathApi = path } = {}) {
  return pathApi.join(homedir, 'Documents', '3D Gen Studio Exports');
}

// Settings an agent may not change through MCP, found in a settings patch: the
// approved folders are the user's decision, so an agent cannot widen them.
export function findMcpLockedSettings(patch) {
  const mcp = patch?.mcp;
  return mcp && typeof mcp === 'object' && Object.hasOwn(mcp, 'exportFolders') ? ['mcp.exportFolders'] : [];
}

// The folders MCP writes may land in: the configured absolute paths, or the
// default folder when there are none.
export function approvedExportFolders(settings, { homedir, pathApi = path } = {}) {
  const configured = settings?.mcp?.exportFolders;
  const folders = (Array.isArray(configured) ? configured : [])
    .filter(folder => typeof folder === 'string')
    .map(folder => folder.trim())
    .filter(folder => folder !== '' && pathApi.isAbsolute(folder));
  return folders.length > 0 ? folders : [defaultExportFolder({ homedir, pathApi })];
}

// Windows rewrites a name ending in a dot or a space, and ":" names an
// alternate data stream, so a folder spelled like that may not be the folder
// that was checked.
// eslint-disable-next-line no-control-regex -- control characters are not allowed in Windows names
const WINDOWS_UNSAFE_SEGMENT = /[<>:"|?*\u0000-\u001f]|[. ]$/;

function hasUnsafeSegment(resolved, pathApi) {
  if (pathApi.sep !== '\\') return false;
  const rest = resolved.slice(pathApi.parse(resolved).root.length);
  return rest.split(/[\\/]+/).some(segment => segment !== '' && WINDOWS_UNSAFE_SEGMENT.test(segment));
}

function refuseOutside(folder, approved) {
  return {
    ok: false,
    status: 403,
    error: `Refusing to write to "${folder}": files written through MCP must go inside an approved export folder `
      + `or a subfolder of one (${approved.map(dir => `"${dir}"`).join(', ')}). Write there instead; `
      + 'the user can approve other folders in Settings > AI Agent > MCP file exports.'
  };
}

// The folder to write into, for an absolute `folder` from the request. A UI
// export gets the folder as asked. An MCP write gets the REAL path it checked,
// so a link swapped in between the check and the write cannot move it, and
// `noOverwrite`.
export async function planExportDestination(folder, {
  fromMcp, settings, homedir, fsApi = fs, pathApi = path
}) {
  const resolved = pathApi.resolve(folder);
  if (!fromMcp) return { ok: true, folder: resolved, noOverwrite: false };

  const approved = approvedExportFolders(settings, { homedir, pathApi });
  if (hasUnsafeSegment(resolved, pathApi)) return refuseOutside(folder, approved);

  const real = await resolveRealPath(resolved, { fsApi, pathApi });
  if (real === null) return refuseOutside(folder, approved);
  for (const root of approved) {
    const realRoot = await resolveRealPath(root, { fsApi, pathApi });
    if (realRoot !== null && isWithin(realRoot, real, pathApi)) {
      return { ok: true, folder: real, noOverwrite: true };
    }
  }
  return refuseOutside(folder, approved);
}

async function exists(fsApi, target) {
  try {
    await fsApi.lstat(target);
    return true;
  } catch (err) {
    // Anything but "not there" counts as taken: never write over what can't be seen.
    return err?.code !== 'ENOENT';
  }
}

// "name-2.ext", "name-3.ext"... the first one free in `folder`. Advice for the
// error message only; the write itself is what decides.
async function freeName(fsApi, pathApi, folder, name) {
  const ext = pathApi.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  for (let n = 2; n < 1000; n++) {
    const candidate = `${stem}-${n}${ext}`;
    if (!(await exists(fsApi, pathApi.join(folder, candidate)))) return candidate;
  }
  return `${stem}-${Date.now()}${ext}`;
}

function conflictError(message) {
  const err = new Error(message);
  err.status = 409;
  return err;
}

async function filesExistError(fsApi, pathApi, folder, names) {
  const advice = [];
  for (const name of names) advice.push(`"${name}" (try "${await freeName(fsApi, pathApi, folder, name)}")`);
  return conflictError(
    `Not written: ${advice.join(', ')} already ${names.length === 1 ? 'exists' : 'exist'} in "${folder}", `
    + 'and files written through MCP never replace an existing file. Use a new file name or a new subfolder.'
  );
}

// Write `files` ([{ name, buffer }], names already reduced to base names) into
// a planned destination, creating the folder. A UI export overwrites. An MCP
// write refuses up front if any name is taken, so it normally writes nothing
// at all, then creates each file exclusively, so a file that appears in the
// meantime is never replaced; if that happens, the files it already wrote are
// removed again.
export async function writeExportFiles(destination, files, { fsApi = fs, pathApi = path } = {}) {
  const { folder, noOverwrite } = destination;
  if (noOverwrite) {
    const taken = [];
    for (const { name } of files) {
      if (await exists(fsApi, pathApi.join(folder, name))) taken.push(name);
    }
    if (taken.length > 0) throw await filesExistError(fsApi, pathApi, folder, taken);
  }

  await fsApi.mkdir(folder, { recursive: true });
  const written = [];
  if (!noOverwrite) {
    for (const { name, buffer } of files) {
      await fsApi.writeFile(pathApi.join(folder, name), buffer);
      written.push(name);
    }
    return written;
  }

  const created = [];
  try {
    for (const { name, buffer } of files) {
      const target = pathApi.join(folder, name);
      const handle = await fsApi.open(target, 'wx');
      created.push(target);
      try {
        await handle.writeFile(buffer);
      } finally {
        await handle.close();
      }
      written.push(name);
    }
  } catch (err) {
    await Promise.all(created.map(target => fsApi.rm(target, { force: true }).catch(() => {})));
    if (err?.code === 'EEXIST') throw await filesExistError(fsApi, pathApi, folder, [pathApi.basename(err.path || '')]);
    throw err;
  }
  return written;
}

// The folder a bundle export (project, VFX, building) writes into: `name`
// under the planned destination. A UI export reuses an existing one, as it
// always has. An MCP export needs a folder that does not exist yet, so nothing
// already in it can be replaced.
export async function createBundleFolder(destination, name, { fsApi = fs, pathApi = path } = {}) {
  const bundleDir = pathApi.join(destination.folder, name);
  if (!destination.noOverwrite) {
    await fsApi.mkdir(bundleDir, { recursive: true });
    return bundleDir;
  }
  const refuse = async () => conflictError(
    `Not exported: the bundle folder "${bundleDir}" already exists, and exports through MCP never write into `
    + `an existing folder. Pass a new name (try "${await freeName(fsApi, pathApi, destination.folder, name)}") `
    + 'or a different folder.'
  );
  if (await exists(fsApi, bundleDir)) throw await refuse();
  await fsApi.mkdir(destination.folder, { recursive: true });
  try {
    await fsApi.mkdir(bundleDir);
  } catch (err) {
    if (err?.code === 'EEXIST') throw await refuse();
    throw err;
  }
  return bundleDir;
}
