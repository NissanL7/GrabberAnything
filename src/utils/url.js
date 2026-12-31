/** URL helpers shared by discovery, downloading, and path mapping. */

export function isHttpUrl(value) {
  try {
    const u = new URL(value);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

/** Strip fragment and normalize, returning null for non-http(s) or malformed URLs. */
export function normalizeUrl(raw, base) {
  if (!raw || typeof raw !== 'string') return null;
  let trimmed = raw.trim();
  // Strip balanced quotes and escapes commonly left by JS/CSS extraction.
  trimmed = trimmed.replace(/^["'`]+|["'`]+$/g, '');
  trimmed = trimmed.replace(/\\\//g, '/').replace(/\\"/g, '"').replace(/\\'/g, "'");
  if (!trimmed || /^(data|blob|javascript|mailto|about|chrome|file|ftp):/i.test(trimmed)) return null;
  try {
    const u = base ? new URL(trimmed, base) : new URL(trimmed);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    u.hash = '';
    return u.href;
  } catch {
    return null;
  }
}

export function hostOf(url) {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return 'unknown';
  }
}

/** Same exact host, or a subdomain of the target host (and vice versa). */
export function isSameSite(url, targetUrl) {
  const a = hostOf(url);
  const b = hostOf(targetUrl);
  if (!a || !b || a === 'unknown' || b === 'unknown') return false;
  return a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`);
}

/** Last path segment without extension, decoded and sanitized. */
export function urlBasename(url) {
  try {
    const path = new URL(url).pathname;
    const last = decodeURIComponent(path.split('/').filter(Boolean).pop() || 'index');
    return last.replace(/\.[a-z0-9]{1,8}$/i, '') || 'index';
  } catch {
    return 'index';
  }
}

/** Short stable hash for deduplicating URL-derived filenames. */
export function shortHash(input, length = 10) {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, '0').slice(0, length);
}

export function parseSrcset(value) {
  if (!value) return [];
  return String(value)
    .split(',')
    .map((entry) => entry.trim().split(/\s+/)[0])
    .filter(Boolean);
}
