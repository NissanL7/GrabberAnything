/**
 * Static JavaScript bundle analysis, following rea's JavaScript workflow
 * principle: inventory and analyze source text without ever executing it.
 * Endpoints, routes, module specifiers, asset references, and the source
 * map pointer are reported with line numbers and explicit confidence;
 * dynamically built URLs (variables, runtime config) stay unknown instead
 * of being guessed.
 *
 * Design adapted from morluto/rea (MIT; see THIRD_PARTY_NOTICES.md). This
 * implementation is original Node.js code for GrabberAnything's asset
 * model; rea's sandbox analyzer and recovery tooling are not included.
 */
import path from 'node:path';
import { readTarget } from '../core/target.js';
import { extractJsAssets } from '../discovery/extract.js';
import { classifyUrl } from '../formats/detect.js';
import { normalizeUrl } from '../utils/url.js';

const MAX_FINDINGS = 500;
const REQUEST_CONTEXT_RE = /(?:fetch\s*\(|axios[\w.]*\s*\(|\$\.(?:get|post|getjson|ajax)\s*\(|\.open\s*\(|eventsource\s*\(|new\s+(?:url|websocket)\s*\()/i;
const API_HINT_RE = /(?:^|\/)(?:api|graphql|auth|users?|mailbox|inbox|messages?|sessions?)(?:\/|$)/i;

function lineOf(text, index) {
  let line = 1;
  for (let i = 0; i < index; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
}

function stringLiterals(text) {
  const values = [];
  const patterns = [/"([^"\\\n]{1,2000})"/g, /'([^'\\\n]{1,2000})'/g, /`([^`\\]{1,2000})`/g];
  for (const pattern of patterns) {
    let match;
    while ((match = pattern.exec(text))) values.push({ value: match[1], index: match.index, end: match.index + match[0].length });
  }
  return values.sort((a, b) => a.index - b.index);
}

function isResolvablePath(value) {
  return /^(?:https?:\/\/|\/|\.\.?\/)/i.test(value);
}

function inferMethod(text, stringIndex, before) {
  const declaration = before.match(/\.(post|put|patch|delete)\s*\($/i) || before.match(/\.\s*(post|put|patch|delete)\s*\(/i);
  if (declaration && REQUEST_CONTEXT_RE.test(before.slice(-80))) return declaration[1].toUpperCase();
  const after = text.slice(stringIndex, stringIndex + 300);
  const method = after.match(/method\s*:\s*['"`](GET|POST|PUT|PATCH|DELETE)['"`]/i);
  return method ? method[1].toUpperCase() : 'GET';
}

/**
 * Analyze JavaScript source text statically. `baseUrl` resolves relative
 * references; for local files the caller supplies a placeholder base and
 * the limitation is recorded there.
 */
export function analyzeJavaScript(text, baseUrl = 'https://local.invalid/script.js') {
  const src = String(text || '');
  const limitations = [{
    code: 'static_only',
    message: 'JavaScript was parsed as text and never executed; endpoints built from variables, runtime config, or server-driven data are unknown rather than guessed.',
  }];
  let truncated = false;
  const cap = (list) => {
    if (list.length > MAX_FINDINGS) { truncated = true; return list.slice(0, MAX_FINDINGS); }
    return list;
  };

  const endpoints = [];
  const routes = [];
  const seenEndpoints = new Set();
  const seenRoutes = new Set();
  for (const { value, index, end } of stringLiterals(src)) {
    if (!value || /^(?:data|blob|javascript|mailto):/i.test(value) || /\s/.test(value)) continue;
    // Template literals with ${...} and string concatenations ('/api/' + id)
    // cannot be resolved exactly, but their static prefix is still useful
    // evidence — reported at template-prefix / concat-prefix confidence,
    // never as exact.
    const templateAt = value.indexOf('${');
    const candidate = templateAt >= 0 ? value.slice(0, templateAt) : value;
    if (!candidate || candidate === '/') continue;
    const isConcat = templateAt < 0 && /^\s*\+(?![+=])/.test(src.slice(end, end + 8));
    // Statement-local context: a fetch( two statements earlier must not
    // claim this string as its URL. Take the text since the last ';' or
    // newline before the literal.
    const boundary = Math.max(src.lastIndexOf(';', index - 1), src.lastIndexOf('\n', index - 1));
    const before = src.slice(boundary + 1, index);
    const line = lineOf(src, index);
    if (REQUEST_CONTEXT_RE.test(before) && isResolvablePath(candidate)) {
      const url = normalizeUrl(candidate, baseUrl);
      if (url) {
        const method = inferMethod(src, index, before);
        const key = `${method} ${url}`;
        if (!seenEndpoints.has(key)) {
          seenEndpoints.add(key);
          endpoints.push({
            url, method, line,
            confidence: templateAt >= 0 ? 'template-prefix' : isConcat ? 'concat-prefix' : (API_HINT_RE.test(new URL(url).pathname) ? 'api' : 'request'),
          });
        }
        continue;
      }
    }
    if (candidate.startsWith('/') && candidate.length > 1 && !/\.[a-z0-9]{1,8}(?:[?#].*)?$/i.test(candidate)) {
      const url = normalizeUrl(candidate, baseUrl);
      if (url && !seenRoutes.has(url)) {
        seenRoutes.add(url);
        routes.push({
          path: candidate, url, line,
          confidence: templateAt >= 0 ? 'template-prefix' : isConcat ? 'concat-prefix' : (API_HINT_RE.test(candidate) ? 'api' : 'route'),
        });
      }
    }
  }

  const imports = [];
  const seenImports = new Set();
  const importPatterns = [
    ['import', /(?:^|[;\n])\s*import\s+(?:[^'"`;]+?\s+from\s+)?['"]([^'"]+)['"]/g],
    ['export-from', /(?:^|[;\n])\s*export\s+[^'"`;]*?\sfrom\s+['"]([^'"]+)['"]/g],
    ['require', /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g],
    ['dynamic-import', /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g],
  ];
  for (const [kind, pattern] of importPatterns) {
    let match;
    while ((match = pattern.exec(src))) {
      const specifier = match[1];
      if (!specifier) continue;
      const key = `${kind}:${specifier}`;
      if (seenImports.has(key)) continue;
      seenImports.add(key);
      const external = !specifier.startsWith('.') && !specifier.startsWith('/') && !/^https?:\/\//i.test(specifier);
      imports.push({
        specifier,
        kind,
        line: lineOf(src, match.index),
        external,
        resolved: !external ? normalizeUrl(specifier, baseUrl) : null,
      });
    }
  }

  let sourceMap = null;
  const mapMatch = src.match(/sourceMappingURL=([^\s'"]+)/);
  if (mapMatch) {
    sourceMap = { reference: mapMatch[1], url: normalizeUrl(mapMatch[1], baseUrl) };
  }

  const assetReferences = extractJsAssets(src, baseUrl).map((record) => ({
    url: record.url,
    category: classifyUrl(record.url).category,
    format: classifyUrl(record.url).format,
  }));

  const cappedEndpoints = cap(endpoints);
  const cappedRoutes = cap(routes);
  const cappedImports = cap(imports);
  const cappedAssets = cap(assetReferences);
  if (truncated) {
    limitations.push({ code: 'findings_truncated', message: `Finding lists were capped at ${MAX_FINDINGS} entries; counts in stats are the capped counts.` });
  }

  return {
    executed: false,
    sourceMap,
    endpoints: cappedEndpoints,
    routes: cappedRoutes,
    imports: cappedImports,
    assetReferences: cappedAssets,
    stats: {
      bytes: Buffer.byteLength(src),
      lines: src ? src.split('\n').length : 0,
      endpoints: cappedEndpoints.length,
      routes: cappedRoutes.length,
      imports: cappedImports.length,
      assetReferences: cappedAssets.length,
    },
    limitations,
    unknowns: [
      'Endpoints assembled from variables or runtime configuration were not resolved; template-literal and concatenated URLs appear only by static prefix at template-prefix/concat-prefix confidence.',
      'Route strings are candidates from literals only; server-side routing was not inspected.',
    ],
  };
}

/** Load a local file or remote URL (robots-aware for HTTP) and analyze it without executing it. */
export async function analyzeJavaScriptTarget(target, options = {}) {
  const loaded = await readTarget(target, options);
  const limit = options.maxTextBytes || 8 * 1024 * 1024;
  const truncated = loaded.buffer.length > limit;
  const text = loaded.buffer.subarray(0, limit).toString('utf8');
  const isRemote = /^https?:\/\//i.test(loaded.sourceUrl || '');
  const baseUrl = isRemote
    ? loaded.sourceUrl
    : `https://local.invalid/${path.basename(loaded.filePath || 'script.js')}`;
  const analysis = analyzeJavaScript(text, baseUrl);
  if (!isRemote) {
    analysis.limitations.push({
      code: 'local_placeholder_base',
      message: `Local file analyzed with placeholder base ${baseUrl} solely to resolve relative references; resolved URLs are not fetchable origins.`,
    });
  }
  if (truncated) {
    analysis.limitations.push({ code: 'input_truncated', message: `Input exceeded maxTextBytes (${limit}); only the first ${limit} bytes were analyzed.` });
  }
  return { target, sourceUrl: loaded.sourceUrl, ...analysis };
}
