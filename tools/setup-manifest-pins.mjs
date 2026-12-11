// Pure helpers for tools/refresh-setup-manifest.mjs: which provider API answers
// for a model URL, how a URL is pinned to a commit, and how setup/setup.json is
// rewritten in place.
//
// setup.json is laid out by hand (tabs, column-aligned one-line entries), so the
// refresh tool edits the text of each entry object rather than re-serialising
// the file: a refresh shows up in a diff as exactly the fields that changed, and
// a refresh with nothing new upstream leaves the file byte-identical.

const COMMIT_PATTERN = /^[0-9a-f]{40}$/;

export function isCommitSha(value) {
  return typeof value === 'string' && COMMIT_PATTERN.test(value);
}

// Hosts the refresh tool knows how to ask for a commit, a sha256 and a size.
// Anything else is reported by the tool, never guessed at.
const PROVIDERS = [
  { provider: 'huggingface', host: 'huggingface.co', pathPrefix: [], defaultBranch: 'main', reservedOwners: ['datasets', 'spaces'] },
  { provider: 'modelscope', host: 'www.modelscope.ai', pathPrefix: ['models'], defaultBranch: 'master', reservedOwners: [] }
];

// Splits "<prefix>/<owner>/<repo>/resolve/<revision>/<file path>" on a known host.
function locate(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:') return null;
  const spec = PROVIDERS.find(candidate => candidate.host === parsed.hostname);
  if (!spec) return null;

  const segments = parsed.pathname.split('/').slice(1);
  if (spec.pathPrefix.some((segment, index) => segments[index] !== segment)) return null;
  const [owner, name, resolve, revision, ...rest] = segments.slice(spec.pathPrefix.length);
  if (!owner || !name || resolve !== 'resolve' || !revision) return null;
  if (spec.reservedOwners.includes(owner)) return null;
  if (rest.length === 0 || rest.some(segment => segment === '')) return null;

  try {
    return {
      spec,
      owner,
      name,
      rawRevision: revision,
      revision: decodeURIComponent(revision),
      filePath: rest.map(decodeURIComponent).join('/')
    };
  } catch {
    return null;
  }
}

// { provider, repo, branch, filePath } for a model URL on a known host, or null.
// A URL already pinned to a commit refreshes from the provider's default branch.
export function providerForUrl(url) {
  const located = locate(url);
  if (!located) return null;
  const { spec, owner, name, revision, filePath } = located;
  return {
    provider: spec.provider,
    repo: `${owner}/${name}`,
    branch: COMMIT_PATTERN.test(revision) ? spec.defaultBranch : revision,
    filePath
  };
}

// The same URL with its revision segment replaced by `commit`. Everything else,
// query string included, is kept as written.
export function pinUrl(url, commit) {
  const located = locate(url);
  if (!located) throw new Error(`Not a known model URL: ${url}`);
  if (!COMMIT_PATTERN.test(commit)) throw new Error(`Not a 40-hex commit: ${commit}`);
  const marker = `/${located.owner}/${located.name}/resolve/${located.rawRevision}/`;
  const at = url.indexOf(marker);
  return `${url.slice(0, at)}/${located.owner}/${located.name}/resolve/${commit}/${url.slice(at + marker.length)}`;
}

const STRING_OR_SCALAR = String.raw`"(?:[^"\\]|\\.)*"|[^,}\s]+`;
const ENTRY_OBJECT = /\{[^{}]*"Url"\s*:\s*"(?:[^"\\]|\\.)*"[^{}]*\}/g;

function setField(objectText, key, value) {
  const json = JSON.stringify(value);
  const existing = new RegExp(`("${key}"\\s*:\\s*)(?:${STRING_OR_SCALAR})`);
  if (existing.test(objectText)) {
    return objectText.replace(existing, (_match, lead) => `${lead}${json}`);
  }
  return objectText.replace(/(\s*)\}$/, (_match, space) => `, "${key}": ${json}${space}}`);
}

// Calls `updateFor(entry)` for every one-line { ..., "Url": ... } object in the
// manifest text. It returns the fields to set (Url, Sha256, Bytes, ...) or null
// to leave the entry alone. Existing fields are replaced where they stand; new
// ones are appended before the closing brace.
export function rewriteManifestText(text, updateFor) {
  return text.replace(ENTRY_OBJECT, objectText => {
    let entry;
    try {
      entry = JSON.parse(objectText);
    } catch {
      return objectText;
    }
    const fields = updateFor(entry);
    if (!fields) return objectText;
    let next = objectText;
    for (const [key, value] of Object.entries(fields)) {
      if (value !== undefined) next = setField(next, key, value);
    }
    return next;
  });
}
