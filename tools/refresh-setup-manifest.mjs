// Pins every Setup Wizard model in setup/setup.json to an upstream commit and
// records its sha256 and exact size.
//
// For each downloadable entry it resolves the current commit of the entry's
// branch (main on Hugging Face, master on ModelScope, unless the URL names
// another), asks the provider's API for the file's sha256 and size at that
// commit, and rewrites Url / Sha256 / Bytes in place. The downloader refuses any
// file that doesn't match, and check:setup (tools/check-setup-manifest.mjs)
// keeps a release from shipping a manifest this tool hasn't pinned.
//
// Run it after adding or updating a model, review the diff, and commit it.
// Nothing new upstream means no diff. Hosts it doesn't know, and files it can't
// get a sha256 for, are listed and left alone (exit 1), never guessed at; the
// entries it could pin are still written.
//
// A pinned URL no longer says which branch it came from, so later refreshes
// follow the provider's default branch. A model that must track another branch
// can't be refreshed by this tool once pinned.
//
//   node tools/refresh-setup-manifest.mjs
//   HF_TOKEN=hf_... node tools/refresh-setup-manifest.mjs   (gated repos)
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { enumerateManifestFiles, manifestEntryPinProblems } from '../setupManifest.js';
import { isCommitSha, pinUrl, providerForUrl, rewriteManifestText } from './setup-manifest-pins.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MANIFEST_PATH = path.join(ROOT, 'setup', 'setup.json');
const HF_PATHS_PER_REQUEST = 50;

async function request(url, init = {}) {
  const headers = { ...init.headers };
  if (process.env.HF_TOKEN && new URL(url).hostname === 'huggingface.co') {
    headers.Authorization = `Bearer ${process.env.HF_TOKEN}`;
  }
  for (let attempt = 1; ; attempt += 1) {
    const response = await fetch(url, { ...init, headers });
    if (response.ok) return response.json();
    const transient = response.status === 429 || response.status >= 500;
    if (!transient || attempt >= 4) {
      const body = (await response.text().catch(() => '')).slice(0, 200);
      throw new Error(`${init.method || 'GET'} ${url} -> ${response.status} ${response.statusText} ${body}`.trim());
    }
    await new Promise(resolve => setTimeout(resolve, attempt * 2000));
  }
}

// Each adapter: headCommit(repo, branch) -> 40-hex sha, and
// filesAt(repo, commit, filePaths) -> Map(filePath -> { sha256, bytes } | { problem }).
const ADAPTERS = {
  huggingface: {
    async headCommit(repo, branch) {
      const info = await request(`https://huggingface.co/api/models/${repo}/revision/${encodeURIComponent(branch)}`);
      return info.sha;
    },
    async filesAt(repo, commit, filePaths) {
      const found = new Map();
      for (let start = 0; start < filePaths.length; start += HF_PATHS_PER_REQUEST) {
        const body = new URLSearchParams(filePaths.slice(start, start + HF_PATHS_PER_REQUEST).map(p => ['paths', p]));
        body.append('expand', 'true');
        const items = await request(`https://huggingface.co/api/models/${repo}/paths-info/${commit}`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body
        });
        for (const item of items) {
          if (item.type !== 'file') continue;
          // Only LFS files carry a sha256 (lfs.oid); a plain git file's oid is a
          // git blob sha1, which the downloader can't check against.
          found.set(item.path, item.lfs?.oid
            ? { sha256: item.lfs.oid, bytes: item.lfs.size ?? item.size }
            : { problem: 'not stored in LFS, so Hugging Face reports no sha256 for it' });
        }
      }
      return found;
    }
  },
  modelscope: {
    async headCommit(repo, branch) {
      const info = await request(`https://www.modelscope.ai/api/v1/models/${repo}/revisions`);
      const match = (info?.Data?.RevisionMap?.Branches || []).find(item => item.Revision === branch);
      if (!match?.Sha) throw new Error(`ModelScope ${repo} has no branch "${branch}"`);
      return match.Sha;
    },
    async filesAt(repo, commit) {
      const info = await request(`https://www.modelscope.ai/api/v1/models/${repo}/repo/files?Recursive=true&Revision=${commit}`);
      if (!info?.Success) throw new Error(`ModelScope ${repo}@${commit}: ${info?.Message || 'file listing failed'}`);
      const found = new Map();
      for (const item of info.Data?.Files || []) {
        if (item.Type !== 'blob') continue;
        found.set(item.Path, item.Sha256 ? { sha256: item.Sha256, bytes: item.Size } : { problem: 'ModelScope reports no Sha256 for it' });
      }
      return found;
    }
  }
};

const text = fs.readFileSync(MANIFEST_PATH, 'utf8');
const urls = [...new Set(enumerateManifestFiles(JSON.parse(text)).map(file => file.url))];

const unknown = [];
const groups = new Map();
for (const url of urls) {
  const located = providerForUrl(url);
  if (!located) {
    unknown.push(url);
    continue;
  }
  const key = JSON.stringify([located.provider, located.repo, located.branch]);
  if (!groups.has(key)) groups.set(key, { ...located, files: [] });
  groups.get(key).files.push({ url, filePath: located.filePath });
}

const updates = new Map();
const failures = [];
for (const { provider, repo, branch, files } of groups.values()) {
  const adapter = ADAPTERS[provider];
  try {
    const commit = await adapter.headCommit(repo, branch);
    if (!isCommitSha(commit)) throw new Error(`${provider} returned no commit for ${repo}@${branch}`);
    const found = await adapter.filesAt(repo, commit, [...new Set(files.map(file => file.filePath))]);
    for (const { url, filePath } of files) {
      const info = found.get(filePath);
      if (!info) {
        failures.push(`${url}: ${filePath} is not in ${repo}@${commit}`);
        continue;
      }
      if (info.problem) {
        failures.push(`${url}: ${info.problem}`);
        continue;
      }
      const update = { Url: pinUrl(url, commit), Sha256: info.sha256, Bytes: info.bytes };
      const problems = manifestEntryPinProblems(update);
      if (problems.length) {
        failures.push(`${url}: ${provider} returned an unusable sha256/size (${problems.join('; ')})`);
      } else {
        updates.set(url, update);
      }
    }
    console.log(`${provider} ${repo}@${branch} -> ${commit} (${files.length} file${files.length === 1 ? '' : 's'})`);
  } catch (err) {
    for (const { url } of files) failures.push(`${url}: ${err.message}`);
  }
}

const next = rewriteManifestText(text, entry => updates.get(entry.Url) ?? null);
if (next !== text) {
  fs.writeFileSync(MANIFEST_PATH, next);
  console.log(`\nsetup/setup.json updated: review the diff and commit it.`);
} else {
  console.log('\nsetup/setup.json is already pinned to the current upstream files.');
}
console.log(`${updates.size} of ${urls.length} model URLs pinned.`);

if (unknown.length || failures.length) {
  if (unknown.length) {
    console.error(`\nFAIL: no provider API known for these hosts; pin them by hand or teach tools/setup-manifest-pins.mjs:`);
    for (const url of unknown) console.error(`  ${url}`);
  }
  if (failures.length) {
    console.error('\nFAIL: could not pin:');
    for (const failure of failures) console.error(`  ${failure}`);
  }
  process.exit(1);
}
