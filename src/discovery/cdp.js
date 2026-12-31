import { classifyUrl, sniff } from '../formats/detect.js';
import { normalizeUrl } from '../utils/url.js';

const CREDENTIAL_HEADERS = new Set(['authorization', 'cookie', 'proxy-authorization', 'x-api-key']);
const CREDENTIAL_QUERY_KEYS = new Set([
  'access_token', 'auth_token', 'api_key', 'apikey', 'token', 'key', 'secret',
  'signature', 'sig', 'x-amz-signature', 'x-amz-credential',
]);
const BROWSER_ONLY_RE = /^(?:blob|data):/i;
const MODEL_PATH_RE = /(?:^|\/)(?:models?|character_models?|avatars?|optimized_preview|model-viewer|download)(?:\/|$)/i;
const MODEL_MIME_RE = /^(?:model\/|application\/(?:gltf|vrm|vnd\.vrm))/i;
const MIME_ASSET_RE = /^(?:image|audio|video|font)\//i;

function redactUrl(value) {
  try {
    const url = new URL(value);
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    return url.href;
  } catch {
    return String(value || '').split(/[?#]/)[0].slice(0, 200);
  }
}

function hasCredentialHeaders(headers) {
  return Object.keys(headers || {}).some((key) => CREDENTIAL_HEADERS.has(key.toLowerCase()));
}

function hasCredentialQuery(url) {
  try {
    const parsed = new URL(url);
    if (parsed.username || parsed.password) return true;
    return [...parsed.searchParams.keys()].some((key) => {
      const normalized = key.toLowerCase();
      return CREDENTIAL_QUERY_KEYS.has(normalized) || normalized.startsWith('x-amz-');
    });
  } catch {
    return true;
  }
}

function modelFormatForMime(mime) {
  if (mime.includes('gltf-binary')) return 'glb';
  if (mime.includes('gltf+json')) return 'gltf';
  if (mime.includes('vrm')) return 'vrm';
  return null;
}

/** Classify a browser request without treating an ordinary page as an asset. */
function classifyCandidate(url, contentType = '') {
  const classified = classifyUrl(url);
  const mime = String(contentType || '').split(';')[0].trim().toLowerCase();
  const detected = sniff(Buffer.alloc(0), url, mime);
  const modelMime = MODEL_MIME_RE.test(mime);
  const modelPath = MODEL_PATH_RE.test(new URL(url).pathname);
  const mimeAsset = MIME_ASSET_RE.test(mime);
  const knownAsset = classified.format !== 'unknown' && !['html', 'htm'].includes(classified.format);
  const htmlResponse = mime === 'text/html' || mime === 'application/xhtml+xml';

  if (htmlResponse && classified.format === 'unknown') return null;
  if (!knownAsset && !modelMime && !modelPath && !mimeAsset) return null;

  let format = classified.format;
  let category = classified.category;
  const mimeModelFormat = modelFormatForMime(mime);
  if (modelMime) {
    category = 'model';
    format = mimeModelFormat || (detected.confidence === 'mime' && detected.format !== 'unknown' ? detected.format : classified.format);
  } else if (modelPath && classified.format === 'unknown') {
    if (detected.confidence === 'mime' && detected.format !== 'unknown') {
      format = detected.format;
      category = detected.category;
    } else {
      category = 'model';
    }
  } else if (classified.format === 'unknown' && detected.confidence === 'mime') {
    format = detected.format;
    category = detected.category;
  }
  return { category, format };
}

/**
 * Convert one CDP request into a downloadable record. This function never
 * returns response bytes: callers can only use the ordinary HTTP downloader.
 */
export function cdpAssetFromRequest(rawUrl, baseUrl, details = {}) {
  const raw = String(rawUrl || '');
  if (BROWSER_ONLY_RE.test(raw)) {
    return { code: 'cdp_browser_only_asset', message: 'Browser-only model URL was not downloaded; use an official download and local conversion instead' };
  }
  const url = normalizeUrl(raw, baseUrl);
  if (!url) return { code: 'cdp_unsupported_url', message: 'Skipped a non-HTTP browser request' };

  const candidate = classifyCandidate(url, details.contentType || '');
  if (!candidate) return { code: 'cdp_not_asset' };
  if (hasCredentialHeaders(details.headers) || hasCredentialQuery(url)) {
    return { code: 'cdp_credentials_skipped', message: `Skipped credential-bearing browser request: ${redactUrl(url)}` };
  }
  const status = Number(details.status);
  if (Number.isFinite(status) && status > 0 && (status < 200 || status >= 300 || status === 206)) {
    return { code: 'cdp_response_not_public', message: `Skipped browser asset response with HTTP ${status}: ${redactUrl(url)}` };
  }
  return {
    record: {
      url,
      category: candidate.category,
      format: candidate.format,
      source: 'cdp',
      sourceUrl: baseUrl,
      depth: 0,
      ...(Number.isFinite(status) && status > 0 ? { responseStatus: status } : {}),
      ...(details.contentType ? { contentType: String(details.contentType) } : {}),
    },
  };
}

function normalizedForComparison(value) {
  try {
    const url = new URL(value);
    url.hash = '';
    return url.href;
  } catch {
    return null;
  }
}

/**
 * Optional Chrome DevTools Protocol capture for assets created by JavaScript or
 * WebGL loaders. It only attaches to a user-supplied websocket endpoint and
 * returns URLs/metadata, never browser response bodies.
 */
export async function captureWithCdp(targetUrl, cdpUrl, waitMs = 5000) {
  if (!cdpUrl) return { urls: [], assets: [], limitations: [{ code: 'cdp_not_configured', message: 'No CDP websocket URL supplied' }] };
  if (typeof WebSocket === 'undefined') {
    return { urls: [], assets: [], limitations: [{ code: 'cdp_unsupported', message: 'This Node.js runtime has no WebSocket implementation' }] };
  }
  const limitations = [];
  const limitationKeys = new Set();
  const urls = new Set();
  const assets = new Map();
  const requests = new Map();
  const addLimitation = (item) => {
    if (!item || item.code === 'cdp_not_asset') return;
    const key = `${item.code}:${item.message}`;
    if (limitationKeys.has(key)) return;
    limitationKeys.add(key);
    limitations.push({ code: item.code, message: item.message });
  };
  const addUrl = (rawUrl, details = {}) => {
    const result = cdpAssetFromRequest(rawUrl, targetUrl, details);
    if (result.code) {
      addLimitation(result);
      return;
    }
    if (!result.record) return;
    const existing = assets.get(result.record.url);
    if (!existing || (!existing.responseStatus && result.record.responseStatus)) assets.set(result.record.url, result.record);
    urls.add(result.record.url);
  };

  let socket;
  try {
    socket = new WebSocket(cdpUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CDP websocket connection timed out')), 10000);
      socket.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      socket.addEventListener('error', () => { clearTimeout(timer); reject(new Error('Could not connect to CDP websocket')); }, { once: true });
    });
    let nextId = 1;
    const pending = new Map();
    let sessionId;
    socket.addEventListener('message', (event) => {
      let message;
      try { message = JSON.parse(String(event.data)); } catch { return; }
      if (pending.has(message.id)) {
        const { resolve, reject } = pending.get(message.id);
        pending.delete(message.id);
        if (message.error) reject(new Error(message.error.message || 'CDP error'));
        else resolve(message.result || {});
      }
      if (message.method === 'Network.requestWillBeSent' && message.params?.request?.url) {
        const request = message.params.request;
        const previous = requests.get(message.params.requestId) || {};
        requests.set(message.params.requestId, {
          ...previous,
          url: request.url,
          headers: request.headers || {},
          status: null,
          contentType: '',
        });
      }
      if (message.method === 'Network.responseReceived' && message.params?.requestId) {
        const response = message.params.response || {};
        const previous = requests.get(message.params.requestId) || {};
        const responseUrl = response.url || previous.url;
        const status = Number(response.status);
        const isRedirect = status >= 300 && status < 400;
        // A redirect response can arrive after the next request event. Keep
        // the newer request URL in that case instead of restoring the old one.
        const keepNewerRequest = isRedirect && previous.url && responseUrl
          && normalizedForComparison(previous.url) !== normalizedForComparison(responseUrl);
        requests.set(message.params.requestId, {
          ...previous,
          url: keepNewerRequest ? previous.url : responseUrl,
          headers: previous.headers || {},
          status: keepNewerRequest ? previous.status : response.status,
          contentType: keepNewerRequest ? previous.contentType : (response.mimeType || response.headers?.['content-type'] || response.headers?.['Content-Type'] || ''),
        });
      }
    });
    socket.addEventListener('close', () => {
      for (const { reject } of pending.values()) reject(new Error('CDP websocket closed'));
      pending.clear();
    });
    const send = (method, params = {}, useSession = true) => new Promise((resolve, reject) => {
      const id = nextId++;
      const message = { id, method, params };
      if (useSession && sessionId) message.sessionId = sessionId;
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`CDP ${method} timed out`)); }, 10000);
      pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (error) => { clearTimeout(timer); reject(error); },
      });
      try { socket.send(JSON.stringify(message)); }
      catch (error) {
        clearTimeout(timer);
        pending.delete(id);
        reject(error);
      }
    });

    // Browser endpoints need a flattened page session; page endpoints do not.
    let shouldNavigate = Boolean(targetUrl);
    try {
      const targets = await send('Target.getTargets', {}, false);
      const pages = (targets.targetInfos || []).filter((item) => item.type === 'page');
      let target = null;
      if (targetUrl) {
        const wanted = normalizedForComparison(targetUrl);
        target = pages.find((item) => normalizedForComparison(item.url) === wanted) || null;
        if (target) shouldNavigate = false;
        // A single page is an unambiguous user-selected endpoint. With several
        // pages, never guess and attach to a different authenticated tab.
        if (!target && pages.length === 1) {
          target = pages[0];
          shouldNavigate = normalizedForComparison(target.url) !== wanted;
        }
        if (!target && pages.length > 1) addLimitation({ code: 'cdp_target_not_found', message: 'CDP target URL did not match a browser page; no page was attached' });
      } else {
        target = pages[0] || null;
      }
      if (target) {
        const attached = await send('Target.attachToTarget', { targetId: target.targetId, flatten: true }, false);
        sessionId = attached.sessionId;
      }
    } catch {
      // A page-level websocket rejects Target domain commands; that is expected.
    }
    await send('Network.enable');
    await send('Page.enable');
    await send('Runtime.enable');
    if (targetUrl && shouldNavigate) {
      try { await send('Page.navigate', { url: targetUrl }); }
      catch (error) { addLimitation({ code: 'cdp_navigate_failed', message: error.message }); }
    }
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, Math.min(waitMs, 60000))));

    for (const request of requests.values()) {
      if (request.url) addUrl(request.url, request);
    }

    // Performance and DOM URLs cover resources served from cache, where a
    // Network.requestWillBeSent event may not be available.
    try {
      const result = await send('Runtime.evaluate', {
        expression: `JSON.stringify({resources: performance.getEntriesByType('resource').map(e => e.name), dom: [...document.querySelectorAll('[src],[href],[data],[poster],[data-src],[data-url],[data-asset],[data-model]')].flatMap(e => ['src','href','data','poster','data-src','data-url','data-asset','data-model'].map(a => e.getAttribute(a)).filter(Boolean))})`,
        returnByValue: true,
      });
      const value = typeof result.result?.value === 'string'
        ? JSON.parse(result.result.value || '{}')
        : (result.result?.value || {});
      for (const raw of [...(value.resources || []), ...(value.dom || [])]) {
        if (typeof raw !== 'string') continue;
        try { addUrl(new URL(raw, targetUrl).href); }
        catch { addUrl(raw); }
      }
    } catch (error) {
      addLimitation({ code: 'cdp_evaluate_failed', message: error.message });
    }
    return { urls: [...urls], assets: [...assets.values()], limitations };
  } catch (error) {
    addLimitation({ code: 'cdp_capture_failed', message: error.message });
    return { urls: [...urls], assets: [...assets.values()], limitations };
  } finally {
    try { socket?.close(); } catch { /* already closed */ }
  }
}
