// File types POST /api/export/mesh may write.
//
// The endpoint writes into any absolute folder the caller names (the export
// dialogs' folder browser, the MCP tools' agent-chosen folders), so the file
// TYPE is what stops it from dropping a script or an executable, e.g. a .bat in
// the Windows Startup folder. Only what the app itself exports or stores is
// allowed:
//   * Export Mesh dialog and MCP mesh tools (src/utils/meshExport.js,
//     mcp/tools/meshTools.js): GLB, glTF + its .bin buffer, FBX, OBJ + .mtl,
//     STL, PLY; OBJ texture maps and baked maps as PNG;
//   * stored assets, copied out as-is by the plain-file export flow and MCP
//     download_asset: images and brushes (IMAGE_EXTENSIONS in server.js),
//     meshes (MESH_EXTENSIONS), and the JSON documents behind workflows, tree
//     presets, VFX graphs and buildings;
//   * motion clips (.bvh), which the animation library imports alongside
//     FBX/GLB.
// Deliberately NOT on the list: anything else an image upload or a ComfyUI
// output happened to be stored as (/api/assets/upload keeps the uploaded
// extension). Other plain raster formats (.tif/.tiff/.avif) are allowed since
// they cannot carry code; .svg is not, because it can carry script that runs
// when the exported file is opened in a browser. Exporting anything else fails
// with this 400.
import path from 'node:path';

export const EXPORT_ALLOWED_EXTENSIONS = new Set([
  '.glb', '.gltf', '.bin', '.fbx', '.obj', '.mtl', '.stl', '.ply',
  '.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.tif', '.tiff', '.avif',
  '.json', '.bvh'
]);

// The name the route writes a file as: its base name only, so a client-sent
// "../../x" cannot leave the chosen folder.
function exportFileName(originalName) {
  return typeof originalName === 'string' ? path.basename(originalName) : '';
}

// True when `name` (a client-sent file name) may be written by the export
// endpoint. Decided on the sanitized base name's final extension, so
// "x.glb.bat" is refused and "x.bat.glb" allowed. Refused outright: no
// extension, dotfiles (".bashrc", ".glb"), and a ":" anywhere, which on NTFS
// names an alternate data stream ("evil.bat:x.glb" writes into evil.bat).
// Windows dropping trailing dots/spaces ("evil.bat.") needs no special case:
// the final extension is then "." or ". ", which is not on the list.
export function isAllowedExportFile(name) {
  const base = exportFileName(name);
  if (!base || base.startsWith('.') || base.includes(':')) return false;
  return EXPORT_ALLOWED_EXTENSIONS.has(path.extname(base).toLowerCase());
}

// The whole-request check, run before anything touches the disk: one refused
// file fails the request, so an export never lands half-written. Returns the
// base names to write in order, or an error naming every refused file.
export function checkExportFiles(originalNames) {
  const names = originalNames.map(exportFileName);
  const rejected = originalNames
    .filter(name => !isAllowedExportFile(name))
    .map(name => (typeof name === 'string' && name.trim() ? name : '(unnamed file)'));
  if (rejected.length > 0) {
    return {
      ok: false,
      error: `Refusing to export ${rejected.join(', ')}: only 3D, image, JSON and BVH files `
        + `(${[...EXPORT_ALLOWED_EXTENSIONS].join(' ')}) can be exported.`
    };
  }
  return { ok: true, names };
}
