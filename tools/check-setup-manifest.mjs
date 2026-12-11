// Fails if any Setup Wizard model in setup/setup.json isn't pinned: every
// downloadable entry needs a Url on an immutable commit (/resolve/<40-hex>/), a
// lowercase sha256 in Sha256 and the exact size in Bytes.
//
// The downloader checks every new model file against Sha256 and Bytes before
// putting it in place, and refuses to fetch a file whose entry has neither. Some
// of these files are PyTorch pickles, where swapped bytes mean code execution
// when ComfyUI loads them, so a release with an unpinned entry either ships a
// wizard that can't download it or one that can't vouch for it.
//
// Wired into the dist scripts alongside check:packaging. Offline: it only reads
// the manifest. To fix a failure, run node tools/refresh-setup-manifest.mjs.
//
//   node tools/check-setup-manifest.mjs [path/to/setup.json]
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { enumerateManifestFiles, findManifestPinProblems } from '../setupManifest.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const manifestPath = path.resolve(process.argv[2] || path.join(ROOT, 'setup', 'setup.json'));
const relative = path.relative(ROOT, manifestPath);
const label = relative && !relative.startsWith('..') && !path.isAbsolute(relative)
  ? relative.split(path.sep).join('/')
  : manifestPath;

let manifest;
try {
  manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
} catch (err) {
  console.error(`FAIL: cannot read ${label}: ${err.message}`);
  process.exit(1);
}

const total = enumerateManifestFiles(manifest).length;
const offenders = findManifestPinProblems(manifest);

if (total === 0) {
  console.error(`FAIL: ${label} lists no downloadable model files.`);
  process.exit(1);
}

if (offenders.length) {
  console.error(`FAIL: ${offenders.length} of ${total} model entries in ${label} are not pinned.\n`);
  for (const { pack, relativeDir, fileName, quality, problems } of offenders) {
    const where = [pack, quality].filter(Boolean).join(' / ');
    console.error(`  ${where}: ${relativeDir}/${fileName} - ${problems.join('; ')}`);
  }
  console.error('\nPin them with: node tools/refresh-setup-manifest.mjs');
  process.exit(1);
}

console.log(`${label}: all ${total} model entries are pinned to a commit with a sha256 and size`);
