import path from 'node:path';
import { hostOf, shortHash, urlBasename } from '../utils/url.js';

/** Categories for assets we can grab. */
export const CATEGORIES = Object.freeze([
  'model',
  'texture',
  'image',
  'audio',
  'video',
  'font',
  'shader',
  'environment',
  'style',
  'script',
  'document',
  'data',
  'archive',
  'email',
  'other',
]);

const SAFE_CHARS = /[^a-zA-Z0-9._-]+/g;

export function sanitizeSegment(input, maxLen = 72) {
  const clean = String(input || '')
    .replace(/\\/g, '/')
    .replace(SAFE_CHARS, '-')
    .replace(/^\.+/, '')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, maxLen);
  return clean || 'item';
}

/** Map an asset URL to a safe, deterministic relative path inside the output root. */
export function relativeAssetPath(url, category = 'other', extension = '') {
  const u = new URL(url);
  let pathname;
  try {
    pathname = decodeURIComponent(u.pathname);
  } catch {
    pathname = u.pathname;
  }
  const dirs = pathname.split('/').filter(Boolean).map((s) => sanitizeSegment(s, 48));
  const base = urlBasename(url);
  const rawName = (dirs.pop() || base).replace(/\.[a-z0-9]{1,8}$/i, '');
  const ext = (extension || path.extname(pathname).replace(/^\./, '') || 'bin')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '') || 'bin';
  const name = `${sanitizeSegment(rawName, 60)}.${ext}`;
  const dirPart = dirs.slice(-3).join('/');
  const rel = path.posix.join(
    sanitizeSegment(hostOf(url), 80),
    sanitizeSegment(category, 24),
    dirPart,
    `${name.replace(/\.[^.]+$/, '')}-${shortHash(url)}.${ext}`,
  );
  return rel;
}

/** Resolve a relative path strictly inside root, throwing on traversal. */
export function resolveInside(root, rel) {
  const absRoot = path.resolve(root);
  const abs = path.resolve(absRoot, rel);
  if (abs !== absRoot && !abs.startsWith(absRoot + path.sep)) {
    throw new Error(`Path escapes output directory: ${rel}`);
  }
  return abs;
}

export function safeRelativePath(root, abs) {
  return path.relative(path.resolve(root), path.resolve(abs)).split(path.sep).join('/');
}
