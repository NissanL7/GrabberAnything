import * as cheerio from 'cheerio';
import { classifyUrl, extensionOf, isModelFormat, sniff } from '../formats/detect.js';
import { normalizeUrl, parseSrcset } from '../utils/url.js';

const ASSET_EXTENSION_RE = /\.(?:glb|gltf|obj|mtl|fbx|stl|ply|dae|collada|3ds|blend|usd|usda|usdc|usdz|vrm|x|md5mesh|md5anim|skp|ifc|step|stp|iges|igs|brep|png|jpe?g|webp|avif|gif|bmp|tiff?|svg|ico|jxl|hdr|exr|ktx2?|dds|basis|mp3|wav|ogg|oga|flac|aac|m4a|opus|mp4|webm|mov|mkv|avi|m4v|woff2?|ttf|otf|eot|css|js|mjs|cjs|pdf|docx?|xlsx?|pptx?|txt|md|json|xml|csv|ya?ml|zip|rar|7z|tar|gz|glsl|vert|frag|wgsl|hlsl)(?:[?#].*)?$/i;
const SCRIPT_EXTENSION_RE = /\.(?:js|mjs|cjs)(?:[?#].*)?$/i;
const MODEL_PATH_RE = /(?:^|\/)(?:models?|assets?|textures?|environments?|shaders?)\//i;

export function matchesTypes(category, types) {
  if (!types?.length) return true;
  if (types.includes('all')) return true;
  if (types.includes(category)) return true;
  if (category === 'texture' && types.includes('image')) return true;
  if (category === 'image' && types.includes('texture')) return true;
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
    if (!isPageLink && !extra.force && classified.category === 'other' && classified.format === 'unknown') return null;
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
  while ((match = urlRe.exec(css))) add(match[1] || match[2] || match[3], `css:${baseUrl}`);
  const importRe = /@import\s+(?:"([^"]+)"|'([^']+)')/gi;
  while ((match = importRe.exec(css))) add(match[1] || match[2], `css:${baseUrl}`);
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
    if (!value || value.includes('${') || /^(?:data|blob|javascript|mailto):/i.test(value)) continue;
    const before = text.slice(Math.max(0, index - 100), index).toLowerCase();
    const looksAsset = ASSET_EXTENSION_RE.test(value) || (MODEL_PATH_RE.test(value) && /\.(?:glb|gltf|obj|fbx|stl|ply|png|jpe?g|webp|hdr|exr|ktx2?)(?:[?#].*)?$/i.test(value));
    const looksModule = SCRIPT_EXTENSION_RE.test(value) && /(?:import|from|require\s*\(|fetch\s*\()/.test(before);
    const looksFetch = /fetch\s*\($/.test(before) && (MODEL_PATH_RE.test(value) || ASSET_EXTENSION_RE.test(value));
    if (looksAsset || looksModule || looksFetch) add(value, `js:${baseUrl}`);
  }
  // CSS url(...) strings occur in JS too, including shader/style loaders.
  extractCssAssets(text, baseUrl, options, records, pages);
  return [...records.values()];
}

function addAttrValues($, selector, attrs, add, source) {
  $(selector).each((_, element) => {
    for (const attr of attrs) {
      const value = $(element).attr(attr);
      if (!value) continue;
      if (attr.toLowerCase().includes('srcset')) parseSrcset(value).forEach((item) => add(item, source));
      else add(value, source);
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
  addAttrValues($, 'link[href]', ['href', 'imagesrcset'], add, source);
  addAttrValues($, 'a[href], area[href]', ['href'], (value, src) => {
    const url = normalizeUrl(value, baseUrl);
    if (!url) return;
    const classified = classifyUrl(url);
    if (classified.category !== 'other' || classified.format !== 'unknown') add(value, src);
    else if (options.crawlPages === true && new URL(url).origin === (options.rootOrigin || new URL(baseUrl).origin)) add(value, src, { page: true, depth: 1 });
  }, source);
  addAttrValues($, 'iframe[src], frame[src]', ['src'], (value, src) => {
    const url = normalizeUrl(value, baseUrl);
    if (options.crawlPages === true && url && new URL(url).origin === (options.rootOrigin || new URL(baseUrl).origin)) add(value, src, { page: true, depth: 1 });
  }, source);
  addAttrValues($, '[data-src], [data-url], [data-asset], [data-model], [data-glb], [data-fbx], [data-obj], [data-stl], [data-ply]', ['data-src', 'data-url', 'data-asset', 'data-model', 'data-glb', 'data-fbx', 'data-obj', 'data-stl', 'data-ply'], add, source);
  $('style').each((_, element) => extractCssAssets($(element).html() || '', baseUrl, options, records, pages));
  $('[style]').each((_, element) => extractCssAssets($(element).attr('style') || '', baseUrl, options, records, pages));
  $('script:not([src])').each((_, element) => extractJsAssets($(element).html() || '', baseUrl, options, records, pages));
  $('meta[content]').each((_, element) => {
    const key = ($(element).attr('property') || $(element).attr('name') || '').toLowerCase();
    if (/image|url|icon|logo|poster|model|texture/.test(key)) add($(element).attr('content'), source);
  });
  return { assets: [...records.values()], pages: [...pages.values()], records, pageRecords: pages };
}

export function extractManifestAssets(text, baseUrl, format = 'json', options = {}) {
  const records = new Map();
  const pages = new Map();
  const add = makeAdder(baseUrl, options, records, pages);
  let json = null;
  if (format === 'gltf' || format === 'json') {
    try { json = JSON.parse(text); } catch { /* handled as generic text below */ }
  }
  if (json && typeof json === 'object' && !Array.isArray(json)) {
    const buffers = Array.isArray(json.buffers) ? json.buffers : [];
    const images = Array.isArray(json.images) ? json.images : [];
    for (const buffer of buffers) {
      if (!buffer || typeof buffer !== 'object') continue;
      if (typeof buffer.uri === 'string' && !buffer.uri.startsWith('data:')) {
        const url = normalizeUrl(buffer.uri, baseUrl);
        if (url) {
          const record = add(buffer.uri, `manifest:${baseUrl}`, { role: 'gltf-buffer', force: true });
          if (record) { record.category = 'data'; record.format = 'bin'; }
        }
      }
    }
    for (const image of images) {
      if (!image || typeof image !== 'object') continue;
      if (typeof image.uri === 'string' && !image.uri.startsWith('data:')) {
        const record = add(image.uri, `manifest:${baseUrl}`, { role: 'gltf-image' });
        if (record) { record.category = 'texture'; }
      }
    }
    const visit = (value) => {
      if (typeof value === 'string') {
        if (ASSET_EXTENSION_RE.test(value) && !value.startsWith('data:')) add(value, `manifest:${baseUrl}`);
      } else if (Array.isArray(value)) value.forEach(visit);
      else if (value && typeof value === 'object') Object.values(value).forEach(visit);
    };
    // Only inspect non-buffer/image fields to avoid duplicate work.
    const copy = { ...json };
    delete copy.buffers;
    delete copy.images;
    visit(copy);
  } else {
    extractJsAssets(text, baseUrl, options, records, pages);
    const urlRe = /(?:href|src|url|init_from)\s*[=:]\s*["']([^"']+)["']/gi;
    let match;
    while ((match = urlRe.exec(text))) if (ASSET_EXTENSION_RE.test(match[1])) add(match[1], `manifest:${baseUrl}`);
  }
  return [...records.values()];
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
