// Route classification for the two run modes.
//
// 'local'  — a desktop install: every route is mounted (today's behaviour).
// 'server' — the Docker deployment: only the shared *data* routes exist. It has
//            no GPU, no ComfyUI, no Python sidecars and no per-user secrets, so
//            the compute and machine-local routes are not merely unused there,
//            they are meaningless and must not answer.
//
// A local install that is pointed at a remote server uses BOTH lists: the
// local-only routes it serves itself, and the remote-data routes it forwards
// (see gateway.js). The two sets are disjoint and between them cover every
// route, which is what makes a single origin work for the frontend.
//
// This is expressed as path tests rather than by moving the 129 route
// registrations out of server.js. Those registrations are interleaved with
// ~9000 lines of helpers; relocating them is the highest-risk change available
// and buys nothing that a path test does not.
import { posix } from 'node:path';

// Whole subtrees that belong to the local machine.
const LOCAL_ONLY_PREFIXES = [
  '/api/comfyui',       // workflow execution (WebSocket to a local ComfyUI)
  '/api/image-edits',   // ComfyUI + vendor-API image editing
  '/api/meshes',        // every mesh op: generate, edit, texture, rig, bake, LODs...
  '/api/mocap',         // video-to-motion sidecar (:8401)
  '/api/setup',         // first-run wizard; downloads models onto the local disk
  '/api/filesystem',    // browses the *server's* disk — nonsense when remote
  '/api/logs',          // tails log files the desktop shell owns
  '/api/remote',        // this install's own remote-server connection settings
  '/mcp',               // MCP clients drive a user's own app, not the shared server
  '/resources'          // bundled reference animation library (mesh editor only)
];

// Individual routes, where a sibling under the same prefix IS shared data.
// /api/motions/library* is the shared motion catalogue and must stay reachable,
// so /api/motions cannot be blanket-listed above.
const LOCAL_ONLY_EXACT = new Set([
  '/api/images/generate',
  '/api/motions/generate',
  '/api/motions/skeleton',
  '/api/motions/health',
  '/api/settings',      // ComfyUI URL, service ports and third-party API keys
  '/api/system/stats',  // reports the container's hardware, not the user's
  '/api/export/mesh'    // writes files to a path on the local filesystem
]);

// Routes that live under a shared-data prefix but must NOT be forwarded, because
// they read or write the *user's own filesystem* while their data lives on the
// shared server. The local handler answers them and pulls what it needs through
// dataStore instead.
//
// Project export writes a .3dgp bundle into a folder the user picked with a
// native folder picker, and import reads one back. Forwarded, the destination
// path was interpreted on the container: "C:\Travaux" is not absolute on Linux,
// so export failed with "The destination folder must be an absolute path" — and
// had it been a POSIX-looking path it would have silently written inside the
// container instead.
//
// These are prefixes, so /api/projects/import/files (the staged-ingest sibling
// the local side posts to directly) is covered too.
const LOCAL_EXECUTION_DATA_PREFIXES = [
  '/api/projects/import'
];

// Same idea, but the path carries an id: /api/projects/42/export, and
// /api/assets/42/vfx-export, /api/assets/42/building-export.
//
// NOTE THE PAIRING IN BOTH CASES. The route that WRITES a bundle to the user's
// disk is listed here and runs locally; its sibling that only builds the PLAN
// (/export-plan, /vfx-export-plan) is deliberately absent, because that half
// has to run where the database is. This classifier sees the path and not the
// method, which is exactly why the two halves have different paths rather than
// being a GET and a POST on one.
const LOCAL_EXECUTION_DATA_PATTERNS = [
  /^\/api\/projects\/[^/]+\/export$/,
  /^\/api\/assets\/[^/]+\/vfx-export$/,
  /^\/api\/assets\/[^/]+\/building-export$/
];

// The subdirectories of data/assets, as URL prefixes.
//
// Load-bearing in TWO places, because the URL prefix /assets serves two
// completely unrelated things:
//
//   /assets/images/1787-42.png   -> data/assets/images/...  (a user asset)
//   /assets/index-DJ9Bu3Jb.js    -> dist/assets/...         (the app's own bundle)
//
// Vite emits its build output flat under dist/assets and express.static serves
// it on the same prefix, so anything that treats '/assets' as one thing gets one
// of the two wrong — and it has already happened twice:
//
//   * the gateway forwarded all of /assets, sending the frontend's own
//     JavaScript to the shared server (different build — 404, blank window);
//   * the auth gate protected all of /assets, answering 401 for that same
//     JavaScript. That one is worse than it looks: the login form IS the
//     JavaScript, so it was a deadlock with no way in.
//
// User assets always sit in one of these subdirectories (see storage.js) and
// Vite's output never does, so the split is unambiguous. Adding a new asset
// subdirectory means adding it here.
export const USER_ASSET_PREFIXES = [
  '/assets/images',
  '/assets/meshes',
  '/assets/thumbnails',
  '/assets/workflows',
  '/assets/brushes',
  '/assets/paintdocs',
  // Smart Segmentation documents. The client reads them through
  // /api/assets/:id/segmentation, but express.static still serves the raw
  // files here, and only a listed prefix is forwarded to a shared server.
  '/assets/segmentations',
  '/assets/wiki',
  '/assets/motions',
  '/assets/animations',
  '/assets/trees',
  '/assets/vfx',
  '/assets/buildings'
];

// The note above says to add each new subdirectory here, and twice it was not
// done -- animations and tree presets both shipped missing, which in remote mode
// looks like a 404 from the LOCAL server for a file that only ever existed on the
// shared one. Nothing about the feature hints that this file is involved, so the
// rule is checked at startup instead of trusted to memory. Directories are made
// on first write, so a name only shows up once the feature has been used; that is
// still far earlier than a user reporting it.
export function findUncoveredAssetDirectories(names) {
  const covered = new Set(USER_ASSET_PREFIXES.map(prefix => prefix.replace('/assets/', '')));
  return Array.from(names || []).filter(name => !covered.has(name));
}

// Everything the shared server owns. Forwarded verbatim by the gateway when a
// remote is configured. /api/health is deliberately absent: a local install
// answers for its own liveness, not the remote's.
const REMOTE_DATA_PREFIXES = [
  '/api/events',                  // SSE mutation bus
  '/api/projects',
  '/api/assets',
  '/api/cards',
  '/api/card-attributes',
  '/api/graph',
  '/api/boards',
  '/api/wiki',
  '/api/vfx/presets',            // the shared starter-effect library, like the wiki
  '/api/vfx/preset-assets',      // and the sprites/meshes those presets draw with
  '/api/tasks',
  '/api/mesh-assemblies',         // global assembly documents; hyphenated so it is NOT
                                  // caught by the '/api/meshes' local-only prefix above
  '/api/motions/library',         // the shared clip catalogue (not /generate)
  '/api/animations/library',      // hand-edited clips, shared like the motions
  '/api/library/comfy-workflows', // workflow DEFINITIONS are shared; execution is local
  '/api/auth',                    // login/logout/me on the shared server
  '/api/users',
  '/wiki-media',

  // Asset bytes. See USER_ASSET_PREFIXES above for why these are listed one by
  // one and not as a blanket '/assets'.
  ...USER_ASSET_PREFIXES
];

function matchesPrefix(pathname, prefixes) {
  return prefixes.some(prefix => pathname === prefix || pathname.startsWith(`${prefix}/`));
}

function normalize(pathname) {
  return String(pathname || '').replace(/\/+$/, '') || '/';
}

function isLocalOnlySpelling(pathname) {
  return LOCAL_ONLY_EXACT.has(pathname) || matchesPrefix(pathname, LOCAL_ONLY_PREFIXES);
}

export function isLocalOnlyPath(rawPath) {
  const spellings = pathSpellings(rawPath);
  return spellings === null || spellings.some(isLocalOnlySpelling);
}

// Asset BYTES, as opposed to the frontend bundle that shares the prefix.
export function isUserAssetPath(pathname) {
  return matchesPrefix(normalize(pathname), USER_ASSET_PREFIXES);
}

// Paths behind an access gate: the server-mode JWT gate (auth.js) and the
// local-mode access-token gate (localAccess.js). The SPA shell served out of
// dist/ is deliberately NOT gated: a browser has to be able to load the app in
// order to render the login form, or to be redirected after presenting a token.
// Asset bytes ARE gated, which is why both gates also read a cookie.
//
// '/assets' is NOT in this list, even though asset bytes live under it, because
// so does the frontend's own bundle (dist/assets/index-<hash>.js). Gating the
// whole prefix answered 401 for the JavaScript that draws the login form — a
// deadlock, and a blank page with no way in. isUserAssetPath() knows the real
// asset subdirectories; see USER_ASSET_PREFIXES above. The gate also covers
// anything nested under /assets, listed or not: Vite's output is flat, and on
// Windows a subdirectory has other names (the 8.3 short name THUMBN~1 for
// thumbnails) that no list can enumerate.
const PROTECTED_PREFIXES = ['/api', '/wiki-media'];
const NESTED_ASSET_PATH = /^\/assets\/[^/]+\/./;

// Paths the server-mode JWT gate answers without a token: they must work
// before a caller can possibly hold one.
const PUBLIC_PATHS = new Set(['/api/health', '/api/auth/login', '/api/auth/bootstrap']);

// Every spelling of a request path that some layer may act on. Express routes
// on the raw path, case-insensitively, leaving %2f inside a single parameter;
// express.static percent-decodes and resolves '..'; Windows file lookups ignore
// case. Each classifier below takes the path as it arrived (req.path) and checks
// all of these, so a spelling can only make a path MORE restricted: gated or
// local-only if any spelling is, public only if all of them are. null means
// "cannot be read safely" (a malformed %) and is treated as restricted.
export function pathSpellings(rawPath) {
  const trim = value => (value.length > 1 ? value.replace(/\/+$/, '') || '/' : value);
  const raw = String(rawPath ?? '');
  let decoded;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return null;
  }
  const canonical = trim(posix.normalize(`/${decoded.replace(/\\/g, '/')}`).toLowerCase());
  return [trim(raw.toLowerCase()), canonical];
}

function isProtectedSpelling(pathname) {
  if (isUserAssetPath(pathname) || NESTED_ASSET_PATH.test(pathname)) return true;
  return PROTECTED_PREFIXES.some(prefix => pathname === prefix || pathname.startsWith(`${prefix}/`));
}

export function isProtectedPath(rawPath) {
  const spellings = pathSpellings(rawPath);
  return spellings === null || spellings.some(isProtectedSpelling);
}

// The server-mode JWT gate (auth.js): does this request need a token?
export function isAuthenticationRequired(rawPath) {
  const spellings = pathSpellings(rawPath);
  if (spellings === null) return true;
  if (spellings.every(pathname => PUBLIC_PATHS.has(pathname))) return false;
  return spellings.some(isProtectedSpelling);
}

function isLocalExecutionSpelling(pathname) {
  if (matchesPrefix(pathname, LOCAL_EXECUTION_DATA_PREFIXES)) return true;
  return LOCAL_EXECUTION_DATA_PATTERNS.some(pattern => pattern.test(pathname));
}

export function isLocalExecutionDataPath(rawPath) {
  const spellings = pathSpellings(rawPath);
  return spellings === null || spellings.some(isLocalExecutionSpelling);
}

// Forwarded if any spelling is shared data and none is local: a re-cased or
// encoded path goes where its canonical form goes, and one that could reach a
// local route is never sent to the shared server. An unreadable path stays here.
export function isRemoteDataPath(rawPath) {
  const spellings = pathSpellings(rawPath);
  if (spellings === null) return false;
  // A local-only route always wins, so /api/motions/generate cannot be dragged
  // remote by the /api/motions/library prefix and /api/settings stays local.
  if (spellings.some(isLocalOnlySpelling)) return false;
  // Likewise a route that runs here but reads the shared data itself.
  if (spellings.some(isLocalExecutionSpelling)) return false;
  return spellings.some(pathname => matchesPrefix(pathname, REMOTE_DATA_PREFIXES));
}

// The record ids a path addresses under a collection, e.g. [42] for
// /api/projects/42/cards with '/api/projects': one per distinct spelling, read
// with Number() like the routes read req.params (Express decodes the parameter,
// so %34%32, 0x2a and +42 are all project 42 to the route). An unreadable path
// still yields whatever its raw spelling holds.
export function idsInPath(rawPath, collection) {
  const spellings = pathSpellings(rawPath) ?? [String(rawPath ?? '').toLowerCase()];
  const ids = spellings
    .filter(pathname => pathname.startsWith(`${collection}/`))
    .map(pathname => Number(pathname.slice(collection.length + 1).split('/')[0]))
    .filter(id => Number.isFinite(id) && id > 0);
  return [...new Set(ids)];
}

// Mount as early as possible — before the body parsers, the auth gate and the
// static mounts. A local-only path should read as absent regardless of whether
// the caller is authenticated, so this deliberately runs ahead of the gate.
export function mountLocalOnlyGuard(app, { mode }) {
  if (mode !== 'server') return;

  app.use((req, res, next) => {
    if (!isLocalOnlyPath(req.path)) return next();
    res.status(404).json({
      error: 'This endpoint runs on your local 3D Gen Studio installation, not on the shared server.',
      path: req.path,
      mode: 'server'
    });
  });
}
