// Whether one path lies inside another.
//
// Lexical checks (isInside, isWithin) use resolve + relative rather than string
// prefixes, so "models-evil" is not inside "models", ".." segments are collapsed
// first, and on Windows (pathApi = path.win32) case and separator style don't
// matter and another drive or a UNC path is never inside. resolveRealPath adds
// the disk's view: where a path really lands once symlinks and junctions along
// it are followed.
import fs from 'node:fs/promises';
import path from 'node:path';

function relativeFrom(root, candidate, pathApi) {
  if (typeof root !== 'string' || root === '' || typeof candidate !== 'string' || candidate === '') {
    return null;
  }
  return pathApi.relative(pathApi.resolve(root), pathApi.resolve(candidate));
}

function isDescendant(relative, pathApi) {
  return relative !== ''
    && relative !== '..'
    && !relative.startsWith(`..${pathApi.sep}`)
    && !pathApi.isAbsolute(relative);
}

// True when `candidate` resolves strictly below `root`.
export function isInside(root, candidate, pathApi = path) {
  const relative = relativeFrom(root, candidate, pathApi);
  return relative !== null && isDescendant(relative, pathApi);
}

// True when `candidate` is `root` itself or resolves below it.
export function isWithin(root, candidate, pathApi = path) {
  const relative = relativeFrom(root, candidate, pathApi);
  return relative !== null && (relative === '' || isDescendant(relative, pathApi));
}

async function isFolder(fsApi, target) {
  try {
    return (await fsApi.stat(target)).isDirectory();
  } catch {
    return false;
  }
}

// The real location of `target`: the real path of its deepest existing
// ancestor (symlinks and junctions followed), with the part that doesn't exist
// yet appended as written. Null when that can't be told safely: a dangling link
// on the way, a file where a folder should be, or an unreadable folder.
export async function resolveRealPath(target, { fsApi = fs, pathApi = path } = {}) {
  let current = pathApi.resolve(target);
  const missing = [];
  for (;;) {
    let real = null;
    try {
      real = await fsApi.realpath(current);
    } catch (err) {
      if (err?.code !== 'ENOENT') return null;
    }
    if (real !== null) {
      // Windows reports a path through a file as ENOENT, not ENOTDIR.
      if (missing.length > 0 && !(await isFolder(fsApi, real))) return null;
      return pathApi.join(real, ...missing.reverse());
    }
    // ENOENT from realpath, yet the entry itself is there: a link to nowhere.
    try {
      await fsApi.lstat(current);
      return null;
    } catch (err) {
      if (err?.code !== 'ENOENT') return null;
    }
    const parent = pathApi.dirname(current);
    if (parent === current) return null;
    missing.push(pathApi.basename(current));
    current = parent;
  }
}
