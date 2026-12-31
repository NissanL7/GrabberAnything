/**
 * Import recorded network evidence in HAR 1.2 format (e.g. exported from
 * your own browser's DevTools Network tab), in the spirit of rea's capture
 * workflows: an offline recording becomes discovery input exactly like a
 * live CDP capture, without re-running the page. Only request URLs and
 * response metadata are read; HAR content bodies are never executed or
 * trusted as instructions.
 *
 * Design adapted from morluto/rea's capture concepts (MIT; see
 * THIRD_PARTY_NOTICES.md). This parser is original code for GrabberAnything.
 */
import { normalizeUrl } from '../utils/url.js';

export const MAX_HAR_ENTRIES = 10000;

function harError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/**
 * Parse HAR text into bounded request entries:
 * [{ url, method, mimeType, status }]. Non-HTTP(S) and malformed entries
 * are skipped; entry count is capped with `truncated: true`. Proxy
 * CONNECT tunnels carry no path and are counted separately
 * (`connectCount`) instead of being reported as request entries — a
 * capture with only CONNECT entries means HTTPS decryption was not
 * active while recording (live-verified with a Reqable mobile export).
 */
export function extractHarEntries(text, { maxEntries = MAX_HAR_ENTRIES } = {}) {
  let har;
  try {
    har = JSON.parse(String(text || ''));
  } catch (error) {
    throw harError('har_invalid_json', `HAR file is not valid JSON: ${error.message}`);
  }
  const entries = har?.log?.entries;
  if (!Array.isArray(entries)) {
    throw harError('har_invalid_format', 'HAR file has no log.entries array (expected HAR 1.2)');
  }
  const out = [];
  let connectCount = 0;
  const limit = Math.max(1, Math.floor(maxEntries) || MAX_HAR_ENTRIES);
  for (const entry of entries.slice(0, limit)) {
    const method = String(entry?.request?.method || 'GET').toUpperCase();
    if (method === 'CONNECT') { connectCount++; continue; }
    const rawUrl = entry?.request?.url;
    if (typeof rawUrl !== 'string' || !rawUrl) continue;
    const url = normalizeUrl(rawUrl);
    if (!url) continue;
    out.push({
      url,
      method,
      mimeType: String(entry.response?.content?.mimeType || entry.response?.mimeType || '').toLowerCase(),
      status: Number.isInteger(entry.response?.status) ? entry.response.status : null,
    });
  }
  return { entries: out, total: entries.length, truncated: entries.length > limit, connectCount };
}
