import * as cheerio from 'cheerio';
import { classifyUrl, extensionOf, isModelFormat, sniff } from '../formats/detect.js';
import { normalizeUrl, parseSrcset } from '../utils/url.js';

const ASSET_EXTENSION_RE = /\.(?:glb|gltf|obj|mtl|fbx|stl|ply|dae|collada|3ds|blend|usd|usda|usdc|usdz|vrm|x|md5mesh|md5anim|skp|ifc|step|stp|iges|igs|brep|binz?|png|jpe?g|webp|avif|gif|bmp|tiff?|svg|ico|jxl|hdr|exr|ktx2?|dds|basis|mp3|wav|ogg|oga|flac|aac|m4a|opus|mp4|webm|mov|mkv|avi|m4v|woff2?|ttf|otf|eot|css|js|mjs|cjs|pdf|docx?|xlsx?|pptx?|txt|md|json|xml|csv|ya?ml|zip|rar|7z|tar|gz|glsl|vert|frag|wgsl|hlsl|eml|mbox|msg|emlx|ics|vcf)(?:[?#].*)?$/i;
const SCRIPT_EXTENSION_RE = /\.(?:js|mjs|cjs)(?:[?#].*)?$/i;
const MODEL_PATH_RE = /(?:^|\/)(?:models?|assets?|textures?|environments?|shaders?)\//i;
/**
 * Path segments used by JS-driven inbox/mail applications (temp-mail style
 * disposable-inbox pages poll JSON endpoints like `/api/inbox` and serve
 * message downloads from `/mail/<id>.eml`). Matching is deliberately narrow:
 * a whole segment must be one of these words, not a substring of prose.
 */
export const INBOX_API_RE = /(?:^|\/)(?:api|mailbox|inbox|messages?|emails?|attachments?|downloads?)(?:\/|$)/i;
const REQUEST_CALL_RE = /(?:fetch\s*\(|axios(?:\.\w+)?\s*\(|\$\.(?:get|post|getJSON|ajax)\s*\(|\.open\s*\((?:[^()]|\([^()]*\))*,?\s*)$/;

export function matchesTypes(category, types) {
  if (!types?.length) return true;
  if (types.includes('all')) return true;
  if (types.includes(category)) return true;
  if (category === 'texture' && types.includes('image')) return true;
  if (category === 'image' && types.includes('texture')) return true;
  if (category === 'email' && types.some((t) => ['mail', 'message', 'messages', 'emails'].includes(t))) return true;
  return false;
}

function makeAdder(baseUrl, options, records, pages) {
  const origin = options.rootOrigin || new URL(baseUrl).origin;
  const add = (raw, source, extra = {}) => {
    const url = normalizeUrl(raw, baseUrl);
    if (!url) return null;
    if (options.sameDomain && new URL(url).origin !== origin) return null;
    const classified = classifyUrl(url);
    const isPageLink = extra.page === true;
    // Unknown suffixes are not page links by themselves. Asset-bearing HTML,
    // CSS, JS, and manifest fields can explicitly retain them so opaque files
    // are reported instead of silently disappearing. Ordinary link/metadata
    // extraction leaves keepUnknown false to avoid downloading page URLs.
    if (!isPageLink && !extra.force && !extra.keepUnknown && classified.category === 'other' && classified.format === 'unknown') return null;
    const record = {
      url,
      category: isPageLink ? 'page' : classified.category,
      format: isPageLink ? 'html' : classified.format,
      source,
      sourceUrl: baseUrl,
      depth: extra.depth || 0,
      ...extra,
    };
    delete record.page;
    delete record.keepUnknown;
    if (isPageLink) {
      if (!pages.has(url)) pages.set(url, { url, depth: record.depth, source });
    } else if (!records.has(url)) {
      records.set(url, record);
    } else if (record.source !== records.get(url).source) {
      records.get(url).sources = [...new Set([...(records.get(url).sources || [records.get(url).source]), record.source])];
    }
    return record;
  };
  return add;
}

export function extractCssAssets(cssText, baseUrl, options = {}, records = new Map(), pages = new Map()) {
  const add = makeAdder(baseUrl, options, records, pages);
  const css = String(cssText || '').replace(/\/\*[\s\S]*?\*\//g, '');
  const urlRe = /url\(\s*(?:"([^"]+)"|'([^']+)'|([^)'"\s]+))\s*\)/gi;
  let match;
  while ((match = urlRe.exec(css))) add(match[1] || match[2] || match[3], `css:${baseUrl}`, { keepUnknown: true });
  const importRe = /@import\s+(?:"([^"]+)"|'([^']+)')/gi;
  while ((match = importRe.exec(css))) add(match[1] || match[2], `css:${baseUrl}`, { keepUnknown: true });
  return [...records.values()];
}

function stringsInJs(text) {
  const values = [];
  const patterns = [/"([^"\\\n]{2,1200})"/g, /'([^'\\\n]{2,1200})'/g, /`([^`\\]{2,1200})`/g];
  for (const pattern of patterns) {
    let match;
    while ((match = pattern.exec(text))) values.push({ value: match[1], index: match.index });
  }
  return values;
}

export function extractJsAssets(jsText, baseUrl, options = {}, records = new Map(), pages = new Map()) {
  const add = makeAdder(baseUrl, options, records, pages);
  const text = String(jsText || '');
  for (const { value, index } of stringsInJs(text)) {
    if (!value || /^(?:data|blob|javascript|mailto):/i.test(value)) continue;
    const before = text.slice(Math.max(0, index - 100), index).toLowerCase();
    if (value.includes('${')) {
      // Template literals such as `/api/mail/${id}`: the collection prefix is
      // still a real endpoint (typically the JSON inbox list), so retain it
      // when it is path-like. Templates starting with a placeholder (unknown
      // base) are skipped rather than guessed.
      if (value.startsWith('${')) continue;
      const prefix = value.slice(0, value.indexOf('${')).replace(/\/+$/, '');
      if (prefix && (INBOX_API_RE.test(prefix) || ASSET_EXTENSION_RE.test(prefix)) && prefix.includes('/')) {
        add(prefix, `js:${baseUrl}`, { keepUnknown: true, category: 'data', format: 'json' });
      }
      continue;
    }
    const looksAsset = ASSET_EXTENSION_RE.test(value) || (MODEL_PATH_RE.test(value) && /\.(?:glb|gltf|obj|fbx|stl|ply|png|jpe?g|webp|hdr|exr|ktx2?)(?:[?#].*)?$/i.test(value));
    const looksModule = SCRIPT_EXTENSION_RE.test(value) && /(?:import|from|require\s*\(|fetch\s*\()/.test(before);
    // JS-driven inboxes poll JSON endpoints: fetch("/api/inbox"),
    // axios.get(`/mail/${id}`) siblings, $.getJSON(...), XHR .open(...).
    // Extensionless API paths are recorded as JSON data so the crawler parses
    // the response and follows message/download URLs inside it. Sniffing at
    // download time still wins if the endpoint actually serves an .eml etc.
    const requestContext = REQUEST_CALL_RE.test(before)
      || /(?:fetch\s*\(|axios[\w.]*\s*\(|\$\.(?:get|post|getjson|ajax)\s*\(|\.open\s*\(|eventsource\s*\(|new\s+url\s*\()/i.test(before);
    const looksFetchApi = requestContext && INBOX_API_RE.test(value) && (value.startsWith('/') || value.includes('/'));
    // Endpoint constants (`const INBOX_API = "/api/inbox"`) carry no fetch
    // call next to the string; an absolute path with an `api` segment in a
    // script is still an endpoint worth polling. Sniffing on download keeps
    // HTML UI routes from being mislabeled.
    const looksApiPath = /^\/(?:[\w.%-]+\/)*api(?:\/|$)/i.test(value) && INBOX_API_RE.test(value);
    if ((looksFetchApi || looksApiPath) && !ASSET_EXTENSION_RE.test(value)) {
      add(value, `js:${baseUrl}`, { keepUnknown: true, category: 'data', format: 'json' });
    } else if (looksAsset || looksModule || looksFetchApi) {
      add(value, `js:${baseUrl}`, { keepUnknown: true });
    }
  }
  // Endpoints assembled by concatenation: fetch("/api/" + "inbox").
  const concatRe = /((?:"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*')(?:\s*\+\s*(?:"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'))+)/g;
  let concatMatch;
  while ((concatMatch = concatRe.exec(text))) {
    const joined = [...concatMatch[1].matchAll(/"([^"\n]*)"|'([^'\n]*)'/g)].map((part) => part[1] ?? part[2] ?? '').join('');
    if (!joined || joined.includes('${')) continue;
    if (ASSET_EXTENSION_RE.test(joined)) add(joined, `js:${baseUrl}`, { keepUnknown: true });
    else if (INBOX_API_RE.test(joined) && joined.includes('/')) add(joined, `js:${baseUrl}`, { keepUnknown: true, category: 'data', format: 'json' });
  }
  // CSS url(...) strings occur in JS too, including shader/style loaders.
  extractCssAssets(text, baseUrl, options, records, pages);
  return [...records.values()];
}

function addAttrValues($, selector, attrs, add, source, keepUnknown = true) {
  $(selector).each((_, element) => {
    for (const attr of attrs) {
      const value = $(element).attr(attr);
      if (!value) continue;
      const extra = { keepUnknown };
      if (attr.toLowerCase().includes('srcset')) parseSrcset(value).forEach((item) => add(item, source, extra));
      else add(value, source, extra);
    }
  });
}

export function extractHtmlAssets(html, baseUrl, options = {}) {
  const records = new Map();
  const pages = new Map();
  const add = makeAdder(baseUrl, options, records, pages);
  const $ = cheerio.load(String(html || ''), { decodeEntities: false });
  const source = `html:${baseUrl}`;

  addAttrValues($, 'img, source, video, audio, track, embed, object, input, use, image, model-viewer, model, gltf, texture', ['src', 'data', 'poster', 'data-src', 'data-url', 'data-asset', 'data-model', 'data-glb', 'data-fbx', 'data-obj', 'data-stl', 'data-ply', 'data-hdr', 'data-environment', 'data-texture', 'srcset', 'data-srcset', 'imagesrcset'], add, source);
  addAttrValues($, 'script[src]', ['src'], add, source);
  addAttrValues($, 'link[href]', ['href', 'imagesrcset'], add, source, false);
  $('a[href], area[href]').each((_, element) => {
    const value = $(element).attr('href');
    if (!value) return;
    const url = normalizeUrl(value, baseUrl);
    if (!url) return;
    const classified = classifyUrl(url);
    const pathname = new URL(url).pathname;
    // Inbox/message pages link to downloads with `<a download>` or a
    // download/attachment/inbox-API path, sometimes without a file
    // extension. Keep those as assets (format is sniffed on download);
    // ordinary navigation links stay pages only.
    const isDownloadLink = $(element).attr('download') !== undefined || INBOX_API_RE.test(pathname);
    if (classified.category !== 'other' || classified.format !== 'unknown') add(value, source);
    else if (isDownloadLink) {
      const record = add(value, source, { keepUnknown: true });
      if (record && INBOX_API_RE.test(pathname)) { record.category = 'data'; record.format = 'json'; }
    } else if (options.crawlPages === true && new URL(url).origin === (options.rootOrigin || new URL(baseUrl).origin)) add(value, source, { page: true, depth: 1 });
  });
  addAttrValues($, 'iframe[src], frame[src]', ['src'], (value, src) => {
    const url = normalizeUrl(value, baseUrl);
    if (options.crawlPages === true && url && new URL(url).origin === (options.rootOrigin || new URL(baseUrl).origin)) add(value, src, { page: true, depth: 1 });
  }, source);
  addAttrValues($, '[data-src], [data-url], [data-asset], [data-model], [data-glb], [data-fbx], [data-obj], [data-stl], [data-ply], [data-download], [data-attachment], [data-file]', ['data-src', 'data-url', 'data-asset', 'data-model', 'data-glb', 'data-fbx', 'data-obj', 'data-stl', 'data-ply', 'data-download', 'data-attachment', 'data-file'], add, source);
  $('style').each((_, element) => extractCssAssets($(element).html() || '', baseUrl, options, records, pages));
  $('[style]').each((_, element) => extractCssAssets($(element).attr('style') || '', baseUrl, options, records, pages));
  $('script:not([src])').each((_, element) => extractJsAssets($(element).html() || '', baseUrl, options, records, pages));
  // Import maps point at module/image entry points the generic script[type]
  // JSON collector misses (type="importmap" does not contain "json").
  $('script[type="importmap"]').each((_, element) => {
    try {
      const visit = (value) => {
        if (typeof value === 'string') {
          if (/^(?:https?:\/\/|\/|\.\.?\/)/i.test(value) || value.includes('/')) add(value, source, { keepUnknown: true });
        } else if (Array.isArray(value)) value.forEach(visit);
        else if (value && typeof value === 'object') Object.values(value).forEach(visit);
      };
      visit(JSON.parse($(element).html() || ''));
    } catch { /* a malformed import map is page content, not a grab failure */ }
  });
  extractEmbeddedJsonAssets($, String(html || ''), baseUrl, options, records, pages);
  $('meta[content]').each((_, element) => {
    const key = ($(element).attr('property') || $(element).attr('name') || '').toLowerCase();
    const pageUrl = key === 'url' || key.endsWith(':url') || key.endsWith('_url');
    if (/image|url|icon|logo|poster|model|texture/.test(key)) add($(element).attr('content'), source, { keepUnknown: !pageUrl });
  });
  return { assets: [...records.values()], pages: [...pages.values()], records, pageRecords: pages };
}

function isResourceReference(value, key = '') {
  if (typeof value !== 'string' || !value || /^(?:data|blob|javascript|mailto):/i.test(value)) return false;
  // A bare `filename`/`name`/`title` value ("welcome.eml") is a label, not a
  // resolvable URL; resolving it against the API base invents phantom paths.
  if (/(?:^|_)name$|filename|title|subject|label/i.test(key) && !/^(?:https?:\/\/|\/|\.\.?\/)/i.test(value)) return false;
  if (ASSET_EXTENSION_RE.test(value)) return true;
  // A JSON field such as osgjsUrl or textureUri can identify an extensionless
  // resource. Do not turn arbitrary names/descriptions into network requests.
  if (!/url|uri|href|link|src|file|path|download|model|texture|image|archive|glb|gltf|osgjs|attach|eml|mail|message|inbox|raw|ics|vcf|calendar|contact/i.test(key)) return false;
  if (/\s/.test(value)) return false;
  return /^(?:https?:\/\/|\/|\.\/|\.\.\/)/i.test(value) || value.includes('/');
}

function extractManifestInto(text, baseUrl, format, options, records, pages, sourceLabel) {
  const add = makeAdder(baseUrl, options, records, pages);
  const source = sourceLabel || `manifest:${baseUrl}`;
  let json = null;
  if (format === 'gltf' || format === 'json') {
    try { json = JSON.parse(text); } catch { /* handled as generic text below */ }
  }
  if (json && typeof json === 'object') {
    if (!Array.isArray(json)) {
      const buffers = Array.isArray(json.buffers) ? json.buffers : [];
      const images = Array.isArray(json.images) ? json.images : [];
      for (const buffer of buffers) {
        if (!buffer || typeof buffer !== 'object') continue;
        if (typeof buffer.uri === 'string' && !buffer.uri.startsWith('data:')) {
          const url = normalizeUrl(buffer.uri, baseUrl);
          if (url) {
            const record = add(buffer.uri, source, { role: 'gltf-buffer', force: true, keepUnknown: true });
            if (record) { record.category = 'data'; record.format = 'bin'; }
          }
        }
      }
      for (const image of images) {
        if (!image || typeof image !== 'object') continue;
        if (typeof image.uri === 'string' && !image.uri.startsWith('data:')) {
          const record = add(image.uri, source, { role: 'gltf-image', keepUnknown: true });
          if (record) { record.category = 'texture'; }
        }
      }
    }
    const visit = (value, key = '') => {
      if (typeof value === 'string') {
        if (isResourceReference(value, key)) add(value, source, { keepUnknown: true });
        // Inbox APIs embed each message body as an HTML string field. Its
        // <img>/<a> references (inline images, attachment links) are real
        // assets, so run the normal HTML extraction over the body.
        if (/html|body|content|message/i.test(key) && /<(?:img|a|link|script|source)[\s>]/i.test(value)) {
          const extracted = extractHtmlAssets(value, baseUrl, options);
          for (const asset of extracted.assets) add(asset.url, source, { keepUnknown: true });
          for (const page of extracted.pages) { if (!pages.has(page.url)) pages.set(page.url, page); }
        }
      } else if (Array.isArray(value)) {
        value.forEach((item) => visit(item, key));
      } else if (value && typeof value === 'object') {
        for (const [childKey, child] of Object.entries(value)) visit(child, childKey);
      }
    };
    // Only inspect non-buffer/image fields to avoid duplicate work.
    if (Array.isArray(json)) visit(json);
    else {
      const copy = { ...json };
      delete copy.buffers;
      delete copy.images;
      visit(copy);
    }
  } else {
    extractJsAssets(text, baseUrl, options, records, pages);
    const urlRe = /(?:href|src|url|init_from)\s*[=:]\s*["']([^"']+)["']/gi;
    let match;
    while ((match = urlRe.exec(text))) {
      if (isResourceReference(match[1], 'url')) add(match[1], source, { keepUnknown: true });
    }
  }
}

export function extractManifestAssets(text, baseUrl, format = 'json', options = {}) {
  const records = new Map();
  const pages = new Map();
  extractManifestInto(text, baseUrl, format, options, records, pages, `manifest:${baseUrl}`);
  return [...records.values()];
}

function extractEmbeddedJsonAssets($, html, baseUrl, options, records, pages) {
  const candidates = [];
  const commentRe = /<!--([\s\S]*?)-->/g;
  let match;
  while ((match = commentRe.exec(html))) candidates.push(match[1]);
  $('script[type]').each((_, element) => {
    if (/json/i.test($(element).attr('type') || '')) candidates.push($(element).html() || '');
  });
  $('[id]').each((_, element) => {
    if (/dom-data/i.test($(element).attr('id') || '')) candidates.push($(element).html() || '', $(element).text() || '');
  });
  $('.dom-data-container').each((_, element) => candidates.push($(element).html() || '', $(element).text() || ''));
  const seen = new Set();
  for (const candidate of candidates) {
    const text = String(candidate || '').trim();
    if (!text || seen.has(text) || !/^(?:\{|\[)/.test(text)) continue;
    seen.add(text);
    try { JSON.parse(text); } catch { continue; }
    extractManifestInto(text, baseUrl, 'json', options, records, pages, `html:${baseUrl}`);
  }
}

export function extractSitemapUrls(xml) {
  const urls = [];
  const re = /<loc>\s*([^<]+?)\s*<\/loc>/gi;
  let match;
  while ((match = re.exec(xml))) {
    const url = normalizeUrl(match[1]);
    if (url) urls.push(url);
  }
  return urls;
}

export function looksLikeAssetUrl(url) {
  const classified = classifyUrl(url);
  return classified.category !== 'other' || classified.format !== 'unknown';
}

export { ASSET_EXTENSION_RE, MODEL_PATH_RE, extensionOf, isModelFormat, sniff };
