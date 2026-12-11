// Secrets in the app settings (third-party API keys, the MCP token, custom API
// auth headers) are only ever used server-side, so they never leave the backend:
// /api/settings and the MCP settings tools mask them on read, and a masked
// object posted back keeps the stored values instead of writing the mask.
// Internal getSettings() callers still see the real values.

export const REDACTED_PLACEHOLDER = '***redacted***';

export const SECRET_KEY_PATTERN = /(api[-_]?key|secret|token|password|credential|authorization)/i;

// Recursively replace secret-keyed, non-empty string values with the
// placeholder. Empty secrets stay empty so the UI can still tell "not set".
// Custom APIs keep their headers/body as JSON text, so a string holding a JSON
// object or array is masked inside too; the text is only re-serialised when
// something in it was masked.
export function redactSecrets(value) {
  if (Array.isArray(value)) return value.map(redactSecrets);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = SECRET_KEY_PATTERN.test(key) && typeof item === 'string' && item.length > 0
        ? REDACTED_PLACEHOLDER
        : redactSecrets(item);
    }
    return out;
  }
  if (typeof value === 'string') return redactJsonText(value);
  return value;
}

function parseJsonText(text) {
  if (!/^\s*[[{]/.test(text)) return undefined;
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function redactJsonText(text) {
  const parsed = parseJsonText(text);
  if (parsed === undefined) return text;
  const redacted = redactSecrets(parsed);
  const serialised = JSON.stringify(redacted);
  return serialised === JSON.stringify(parsed) ? text : serialised;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Dotted paths of every secret-keyed field in a patch. The MCP update_settings
// tool refuses these outright rather than restoring them: a caller that meant
// to set a credential learns it did not happen.
export function collectSecretPaths(value, trail = []) {
  const found = [];
  if (Array.isArray(value)) {
    value.forEach((item, index) => found.push(...collectSecretPaths(item, [...trail, String(index)])));
  } else if (isPlainObject(value)) {
    for (const [key, item] of Object.entries(value)) {
      const path = [...trail, key];
      if (SECRET_KEY_PATTERN.test(key)) found.push(path.join('.'));
      else found.push(...collectSecretPaths(item, path));
    }
  }
  return found;
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

// Shape check for a POST /api/settings body before it is merged. Returns an
// error message, or null when the body may be merged.
export function validateSettingsPatch(body) {
  if (!isPlainObject(body)) return 'Settings must be a JSON object.';
  const forbidden = findForbiddenKey(body);
  return forbidden ? `Settings may not contain the key "${forbidden}".` : null;
}

function findForbiddenKey(value) {
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findForbiddenKey(item);
      if (found) return found;
    }
  } else if (isPlainObject(value)) {
    for (const [key, item] of Object.entries(value)) {
      if (FORBIDDEN_KEYS.has(key)) return key;
      const found = findForbiddenKey(item);
      if (found) return found;
    }
  }
  return null;
}

// The mirror of redactSecrets for an incoming settings patch: every
// secret-keyed placeholder is replaced by the stored value it stands for (or
// dropped when nothing is stored there), so a client that posts back what it
// read never overwrites a real key with the mask. Any other value, including
// "", is kept as given. Arrays are replaced wholesale by the settings merge, so
// their entries are restored too, matched to the stored entry by id when they
// have one and by position otherwise.
export function restoreRedactedSecrets(patch, current) {
  if (Array.isArray(patch)) {
    const stored = Array.isArray(current) ? current : [];
    return patch.map((item, index) => restoreRedactedSecrets(item, storedCounterpart(item, index, stored)));
  }
  if (isPlainObject(patch)) {
    const stored = isPlainObject(current) ? current : {};
    const out = {};
    for (const [key, item] of Object.entries(patch)) {
      const hasStored = Object.hasOwn(stored, key);
      if (item === REDACTED_PLACEHOLDER && SECRET_KEY_PATTERN.test(key)) {
        if (hasStored) out[key] = stored[key];
        continue;
      }
      out[key] = restoreRedactedSecrets(item, hasStored ? stored[key] : undefined);
    }
    return out;
  }
  if (typeof patch === 'string' && patch.includes(REDACTED_PLACEHOLDER)) {
    return restoreJsonText(patch, current);
  }
  return patch;
}

function storedCounterpart(item, index, stored) {
  if (isPlainObject(item) && item.id !== undefined && item.id !== null) {
    return stored.find(entry => isPlainObject(entry) && String(entry.id) === String(item.id));
  }
  return stored[index];
}

function restoreJsonText(text, current) {
  // Untouched since it was read: keep the stored text byte for byte.
  if (typeof current === 'string' && redactJsonText(current) === text) return current;
  const parsed = parseJsonText(text);
  if (parsed === undefined) return text;
  const stored = typeof current === 'string' ? parseJsonText(current) : current;
  return JSON.stringify(restoreRedactedSecrets(parsed, stored));
}
