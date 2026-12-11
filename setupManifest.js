// Setup manifest gate: which files the /api/setup/* routes may download or
// stat, and where they may put them.
//
// The Setup Wizard builds its download list from setup/setup.json and sends
// { relativeDir, fileName, url, expectedBytes } per file. Those values arrive in
// a request body, so the server never trusts them: every requested file has to
// be one the manifest lists, with the exact ComfyUIPaths dir, file name and URL,
// and every destination has to resolve inside the ComfyUI models folder.
import path from 'node:path';

// "DiffusionModels" is a map of quality -> entry; every other ComfyUIPaths
// category holds a single entry or an array of them. Mirrors the wizard's
// buildFileList (src/components/SetupWizardModal.jsx).
const QUALITY_MAP_CATEGORY = 'DiffusionModels';

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isUsableEntry(entry) {
  return isPlainObject(entry)
    && typeof entry.FileName === 'string' && entry.FileName !== ''
    && typeof entry.Url === 'string' && entry.Url !== '';
}

// Every downloadable file in the manifest: all packs, all qualities, all
// categories. Each item keeps the manifest entry it came from in `entry`, so
// fields the manifest grows later (hashes, exact sizes) reach the downloader.
export function enumerateManifestFiles(manifest) {
  const comfyPaths = isPlainObject(manifest?.ComfyUIPaths) ? manifest.ComfyUIPaths : {};
  const packs = Array.isArray(manifest?.Models) ? manifest.Models : [];
  const files = [];

  const add = (pack, category, relativeDir, quality, entry) => {
    if (!isUsableEntry(entry)) return;
    files.push({
      pack: typeof pack?.Name === 'string' ? pack.Name : '',
      category,
      quality,
      relativeDir,
      fileName: entry.FileName,
      url: entry.Url,
      entry
    });
  };

  for (const pack of packs) {
    if (!isPlainObject(pack)) continue;
    for (const [category, relativeDir] of Object.entries(comfyPaths)) {
      if (typeof relativeDir !== 'string' || relativeDir === '') continue;
      const value = pack[category];
      if (category === QUALITY_MAP_CATEGORY) {
        if (!isPlainObject(value)) continue;
        for (const [quality, entry] of Object.entries(value)) {
          add(pack, category, relativeDir, quality, entry);
        }
      } else {
        const entries = Array.isArray(value) ? value : (value ? [value] : []);
        for (const entry of entries) add(pack, category, relativeDir, null, entry);
      }
    }
  }
  return files;
}

function manifestFileKey(relativeDir, fileName, url) {
  return JSON.stringify([relativeDir, fileName, url]);
}

// Checks a requested file list against the enumerated manifest. All or nothing:
// one unknown file rejects the request. A match is the manifest's own item plus
// the request's advisory expectedBytes.
export function matchRequestedFiles(allowedFiles, requestedFiles) {
  const allowed = new Map();
  for (const file of allowedFiles) {
    allowed.set(manifestFileKey(file.relativeDir, file.fileName, file.url), file);
  }

  const files = [];
  const rejected = [];
  requestedFiles.forEach((requested, index) => {
    const { relativeDir, fileName, url, expectedBytes } = isPlainObject(requested) ? requested : {};
    const known = typeof relativeDir === 'string' && typeof fileName === 'string' && typeof url === 'string'
      ? allowed.get(manifestFileKey(relativeDir, fileName, url))
      : undefined;
    if (known) {
      files.push({ ...known, expectedBytes });
    } else {
      rejected.push({ index, relativeDir, fileName, url });
    }
  });

  return rejected.length > 0 ? { ok: false, rejected } : { ok: true, files };
}

// True when `candidate` resolves strictly below `root`. Uses resolve + relative
// rather than string prefixes, so "models-evil" is not inside "models", ".."
// segments are collapsed first, and on Windows (pathApi = path.win32) case and
// separator style don't matter and another drive or a UNC path is never inside.
export function isInside(root, candidate, pathApi = path) {
  if (typeof root !== 'string' || root === '' || typeof candidate !== 'string' || candidate === '') {
    return false;
  }
  const relative = pathApi.relative(pathApi.resolve(root), pathApi.resolve(candidate));
  return relative !== ''
    && relative !== '..'
    && !relative.startsWith(`..${pathApi.sep}`)
    && !pathApi.isAbsolute(relative);
}

// Where a ComfyUIPaths-relative path lives on disk. Paths under "models/" go to
// the custom models folder when one is set (ComfyUI's extra_model_paths), the
// rest stay under the ComfyUI folder.
function resolveComfySubPath(comfyPath, relativePath, modelsPath, pathApi = path) {
  const normalizedRelative = String(relativePath || '').replace(/^[/\\]+/, '');
  if (modelsPath) {
    const afterModels = normalizedRelative.replace(/^models(?:[/\\]+|$)/, '');
    if (afterModels !== normalizedRelative) {
      return pathApi.join(modelsPath, afterModels);
    }
  }
  return pathApi.join(comfyPath, normalizedRelative);
}

function modelsRoot(comfyPath, modelsPath, pathApi) {
  return modelsPath ? modelsPath : pathApi.join(comfyPath, 'models');
}

const MAX_NAMED_IN_ERROR = 5;
const MAX_ECHOED_CHARS = 200;

function describeRequested({ relativeDir, fileName, url }) {
  const show = value => {
    const text = typeof value === 'string' ? value : String(JSON.stringify(value ?? null));
    return text.length > MAX_ECHOED_CHARS ? `${text.slice(0, MAX_ECHOED_CHARS)}...` : text;
  };
  return `${show(relativeDir)}/${show(fileName)} from ${show(url)}`;
}

function listForError(items, describe) {
  const named = items.slice(0, MAX_NAMED_IN_ERROR).map(describe).join('; ');
  const more = items.length - MAX_NAMED_IN_ERROR;
  return more > 0 ? `${named}; and ${more} more` : named;
}

function refuseOutsideRoot(root, items, pathOf, describe, pathApi) {
  const escaping = items.filter(item => !isInside(root, pathOf(item), pathApi));
  if (escaping.length === 0) return null;
  return {
    ok: false,
    status: 400,
    error: `Outside the models folder (${root}): ${listForError(escaping, describe)}`
  };
}

// The whole decision for /api/setup/check-files and /api/setup/download: every
// requested file must be a manifest entry and must resolve inside the models
// folder. Returns the matched manifest items with their destinationPath, or a
// 400 error naming the offending files.
export function planSetupFiles(manifest, { comfyPath, modelsPath, files }, pathApi = path) {
  const match = matchRequestedFiles(enumerateManifestFiles(manifest), files);
  if (!match.ok) {
    return {
      ok: false,
      status: 400,
      error: `Not in the setup manifest: ${listForError(match.rejected, describeRequested)}`
    };
  }

  const root = modelsRoot(comfyPath, modelsPath, pathApi);
  const planned = match.files.map(file => ({
    ...file,
    destinationPath: resolveComfySubPath(comfyPath, pathApi.join(file.relativeDir, file.fileName), modelsPath, pathApi)
  }));
  const destinationOf = file => file.destinationPath;
  return refuseOutsideRoot(root, planned, destinationOf, destinationOf, pathApi) || { ok: true, files: planned };
}

// The ComfyUIPaths folders /api/setup/check-comfy-path creates, each resolved
// and checked to sit inside the models folder.
export function planComfySubfolders(manifest, { comfyPath, modelsPath }, pathApi = path) {
  const comfyPaths = isPlainObject(manifest?.ComfyUIPaths) ? manifest.ComfyUIPaths : {};
  const root = modelsRoot(comfyPath, modelsPath, pathApi);
  const folders = Object.values(comfyPaths)
    .filter(relativePath => typeof relativePath === 'string' && relativePath !== '')
    .map(relativePath => ({ relativePath, target: resolveComfySubPath(comfyPath, relativePath, modelsPath, pathApi) }));
  return refuseOutsideRoot(root, folders, folder => folder.target, folder => folder.relativePath, pathApi)
    || { ok: true, folders };
}
