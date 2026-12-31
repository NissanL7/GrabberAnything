import { limitation } from './evidence.js';

/** Minimal p-limit equivalent with ordered results. */
export async function mapConcurrent(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (cursor < items.length) {
      const i = cursor++;
      try {
        results[i] = { ok: true, value: await worker(items[i], i) };
      } catch (error) {
        results[i] = { ok: false, error };
      }
    }
  });
  await Promise.all(runners);
  return results;
}

function parseRobotsLine(line) {
  const clean = line.replace(/#.*$/, '').trim();
  if (!clean) return null;
  const idx = clean.indexOf(':');
  if (idx < 0) return null;
  return [clean.slice(0, idx).trim().toLowerCase(), clean.slice(idx + 1).trim()];
}

/** Minimal robots.txt parser: supports UA groups, Allow/Disallow, longest-match wins. */
export function parseRobots(txt, userAgent = '*') {
  const groups = new Map();
  let current = [];
  let seenRule = false;
  for (const line of txt.split(/\r?\n/)) {
    const pair = parseRobotsLine(line);
    if (!pair) continue;
    const [field, value] = pair;
    if (field === 'user-agent') {
      // Consecutive User-agent lines belong to one group. A rule starts a new
      // group when the next User-agent line is encountered.
      if (seenRule) { current = []; seenRule = false; }
      const ua = value.toLowerCase();
      if (!current.includes(ua)) current.push(ua);
      if (!groups.has(ua)) groups.set(ua, []);
    } else if (field === 'allow' || field === 'disallow') {
      seenRule = true;
      for (const ua of current) {
        if (!groups.has(ua)) groups.set(ua, []);
        if (value) groups.get(ua).push({ allow: field === 'allow', rule: value });
      }
    }
  }
  const uaLower = userAgent.toLowerCase();
  const candidates = [...groups.keys()]
    .filter((k) => k !== '*' && uaLower.includes(k))
    .sort((a, b) => b.length - a.length);
  // The most specific matching group wins; the wildcard group is fallback only.
  return [...(candidates.length ? groups.get(candidates[0]) : groups.get('*') || [])];
}

function robotsRuleMatches(rule, pathname) {
  const anchored = rule.endsWith('$');
  const body = anchored ? rule.slice(0, -1) : rule;
  const expression = body.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*');
  try {
    return new RegExp(`^${expression}${anchored ? '$' : ''}`).test(pathname);
  } catch {
    return pathname.startsWith(body);
  }
}

export function robotsAllows(rules, url) {
  let pathname;
  try {
    const u = new URL(url);
    pathname = u.pathname + u.search;
  } catch {
    return true;
  }
  let best = null;
  for (const { allow, rule } of rules) {
    if (robotsRuleMatches(rule, pathname)) {
      if (!best || rule.length > best.rule.length || (rule.length === best.rule.length && allow)) {
        best = { allow, rule };
      }
    }
  }
  return best ? best.allow : true;
}

function requestError(code, message, details = {}) {
  const error = new Error(message);
  error.code = code;
  error.retryable = false;
  Object.assign(error, details);
  return error;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const SENSITIVE_HEADERS = new Set(['authorization', 'cookie', 'proxy-authorization']);
const MAX_COOKIES_PER_DOMAIN = 50;

/**
 * Parse one Set-Cookie header line into a jar entry. Host-only by default;
 * a Domain attribute is honored only when the response host is that domain
 * or a subdomain of it. Secure/HttpOnly are not enforced here (this is a
 * non-browser client; cookies only ever go back to their own origin).
 */
function parseSetCookie(line, requestUrl) {
  if (typeof line !== 'string' || !line.includes('=')) return null;
  const parts = line.split(';');
  const pair = parts.shift() || '';
  const eq = pair.indexOf('=');
  const name = pair.slice(0, eq).trim();
  const value = pair.slice(eq + 1).trim();
  if (!name) return null;
  let host;
  try { host = new URL(requestUrl).hostname.toLowerCase(); } catch { return null; }
  let domain = host;
  let path = '/';
  let expiresAt = null;
  let maxAge = null;
  for (const part of parts) {
    const attrEq = part.indexOf('=');
    const key = (attrEq >= 0 ? part.slice(0, attrEq) : part).trim().toLowerCase();
    const val = attrEq >= 0 ? part.slice(attrEq + 1).trim() : '';
    if (key === 'domain' && val) {
      const declared = val.replace(/^\./, '').toLowerCase();
      if (host === declared || host.endsWith(`.${declared}`)) domain = declared;
    } else if (key === 'path' && val.startsWith('/')) {
      path = val;
    } else if (key === 'max-age' && /^-?\d+$/.test(val)) {
      maxAge = Number(val);
    } else if (key === 'expires') {
      const parsed = Date.parse(val);
      if (!Number.isNaN(parsed)) expiresAt = parsed;
    }
  }
  if (maxAge != null) expiresAt = Date.now() + maxAge * 1000;
  return { name, value, domain, path, expiresAt };
}

function setCookieLines(headers) {
  if (headers && typeof headers.getSetCookie === 'function') {
    try {
      const values = headers.getSetCookie();
      if (Array.isArray(values)) return values;
    } catch { /* fall through to the single-header form */ }
  }
  const single = headers?.get?.('set-cookie');
  return single ? [single] : [];
}

function cookiePairsOf(headerValue) {
  const pairs = new Map();
  for (const part of String(headerValue || '').split(';')) {
    const eq = part.indexOf('=');
    if (eq < 1) continue;
    const name = part.slice(0, eq).trim();
    if (name) pairs.set(name, part.slice(eq + 1).trim());
  }
  return pairs;
}

export class HttpClient {
  constructor(options) {
    this.options = options;
    this.headers = {
      'User-Agent': options.userAgent || 'GrabberAnything/0.5.2',
      ...options.headers,
    };
    this.robotsCache = new Map();
    this.robotsWarnings = [];
    // Per-domain session cookies (domain -> Map(name+path -> entry)). Real
    // inbox APIs set a mailbox cookie on the homepage and reject later API
    // or .eml requests that arrive without it, so cookies must persist for
    // the whole run (discovery through download), like a browser session.
    this.cookieJar = new Map();
  }

  clearCookies() {
    this.cookieJar.clear();
  }

  #storeCookies(headers, requestUrl) {
    const now = Date.now();
    for (const line of setCookieLines(headers)) {
      const cookie = parseSetCookie(line, requestUrl);
      if (!cookie) continue;
      let jar = this.cookieJar.get(cookie.domain);
      if (!jar) { jar = new Map(); this.cookieJar.set(cookie.domain, jar); }
      const key = `${cookie.name}\u0000${cookie.path}`;
      if (cookie.value === '' || (cookie.expiresAt != null && cookie.expiresAt <= now)) {
        jar.delete(key);
        continue;
      }
      jar.delete(key);
      jar.set(key, cookie);
      while (jar.size > MAX_COOKIES_PER_DOMAIN) jar.delete(jar.keys().next().value);
    }
  }

  /** Jar cookies for this URL, with any explicit Cookie header winning by name. */
  #cookieHeaderFor(url, explicitValue) {
    let parsed;
    try { parsed = new URL(url); } catch { return ''; }
    const host = parsed.hostname.toLowerCase();
    const now = Date.now();
    const merged = new Map();
    for (const [domain, jar] of this.cookieJar) {
      if (host !== domain && !host.endsWith(`.${domain}`)) continue;
      for (const [key, cookie] of jar) {
        if (cookie.expiresAt != null && cookie.expiresAt <= now) { jar.delete(key); continue; }
        if (parsed.pathname.startsWith(cookie.path)) merged.set(cookie.name, cookie.value);
      }
    }
    for (const [name, value] of cookiePairsOf(explicitValue)) merged.set(name, value);
    return [...merged.entries()].map(([name, value]) => `${name}=${value}`).join('; ');
  }

  /** Perform one HTTP request with timeout, retries, redirect policy, and a hard byte cap. */
  async request(url, { maxBytes, headers = {}, timeout, retries, checkRedirectPolicy = true, target = false } = {}) {
    let initialOrigin;
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('unsupported protocol');
      initialOrigin = parsed.origin;
    } catch {
      throw requestError('invalid_url', `Invalid HTTP(S) URL: ${url}`);
    }
    const allowedOrigin = this.options.rootOrigin || initialOrigin;
    const limit = maxBytes ?? this.options.maxBytes ?? 100 * 1024 * 1024;
    const attemptTimeout = timeout ?? this.options.timeout ?? 20000;
    const maxRetries = retries ?? this.options.retries ?? 2;
    let lastError;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), attemptTimeout);
      try {
        let currentUrl = url;
        let currentHeaders = { ...this.headers, ...headers };
        for (let redirectCount = 0; ; redirectCount++) {
          const explicitCookie = Object.entries(currentHeaders).find(([key]) => key.toLowerCase() === 'cookie')?.[1];
          const outgoingHeaders = { ...currentHeaders };
          for (const key of Object.keys(outgoingHeaders)) {
            if (key.toLowerCase() === 'cookie') delete outgoingHeaders[key];
          }
          const cookieHeader = this.#cookieHeaderFor(currentUrl, explicitCookie);
          if (cookieHeader) outgoingHeaders.Cookie = cookieHeader;
          const res = await fetch(currentUrl, {
            method: 'GET',
            redirect: 'manual',
            headers: outgoingHeaders,
            signal: controller.signal,
          });
          // Persist session cookies from every hop (including redirects) so
          // later API/download requests to this origin carry the session.
          this.#storeCookies(res.headers, currentUrl);
          if (REDIRECT_STATUSES.has(res.status)) {
            const location = res.headers.get('location');
            if (res.body) await res.body.cancel().catch(() => {});
            if (!location) throw requestError('invalid_redirect', `HTTP ${res.status} redirect has no Location header`, { url: currentUrl, status: res.status });
            let nextUrl;
            try { nextUrl = new URL(location, currentUrl).href; }
            catch { throw requestError('invalid_redirect', `Invalid redirect Location: ${location}`, { url: currentUrl, status: res.status }); }
            let nextOrigin;
            try {
              const parsed = new URL(nextUrl);
              if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('unsupported protocol');
              nextOrigin = parsed.origin;
            } catch {
              throw requestError('redirect_blocked', `Redirect to a non-HTTP URL was blocked: ${nextUrl}`, { url: currentUrl, redirectUrl: nextUrl });
            }
            if (redirectCount >= 10) throw requestError('too_many_redirects', `Too many redirects while fetching ${url}`, { url });
            if (this.options.sameDomain && nextOrigin !== allowedOrigin) {
              throw requestError('redirect_blocked', `Cross-origin redirect blocked by sameDomain: ${nextUrl}`, { url: currentUrl, redirectUrl: nextUrl });
            }
            // Checking policy before the next fetch is important: following a
            // redirect first would already have downloaded the protected body.
            if (checkRedirectPolicy && !await this.isAllowed(nextUrl, { target })) {
              throw requestError('redirect_blocked', `Redirect blocked by robots.txt, include, or exclude policy: ${nextUrl}`, { url: currentUrl, redirectUrl: nextUrl });
            }
            if (nextOrigin !== new URL(currentUrl).origin) {
              currentHeaders = Object.fromEntries(Object.entries(currentHeaders).filter(([key]) => !SENSITIVE_HEADERS.has(key.toLowerCase())));
            }
            currentUrl = nextUrl;
            continue;
          }
          const wafAction = String(res.headers.get('x-amzn-waf-action') || '').toLowerCase();
          if (wafAction && /challenge|captcha|block|silent/.test(wafAction)) {
            if (res.body) await res.body.cancel().catch(() => {});
            const code = /challenge|captcha/.test(wafAction) ? 'waf_challenge' : 'waf_blocked';
            throw requestError(code, `AWS WAF ${wafAction} response (HTTP ${res.status}); challenge content was not parsed`, {
              status: res.status,
              url: currentUrl,
            });
          }
          if (!res.ok) {
            if (res.body) await res.body.cancel().catch(() => {});
            const err = new Error(`HTTP ${res.status} ${res.statusText}`);
            err.status = res.status;
            err.retryable = res.status === 408 || res.status === 429 || res.status >= 500;
            throw err;
          }
          const declared = Number(res.headers.get('content-length'));
          if (Number.isFinite(declared) && declared > limit) {
            const err = new Error(`Asset exceeds maxBytes (${declared} > ${limit})`);
            err.code = 'too_large';
            err.retryable = false;
            throw err;
          }
          const buffer = await this.#readCapped(res, limit);
          // A 202 with no representation is commonly an asynchronous WAF
          // challenge. It is not a successful, inspectable asset response.
          if (res.status === 202 && buffer.length === 0) {
            throw requestError('empty_response', `HTTP 202 returned an empty response for ${currentUrl}`, {
              status: res.status,
              url: currentUrl,
            });
          }
          return {
            url,
            finalUrl: currentUrl,
            status: res.status,
            headers: res.headers,
            contentType: res.headers.get('content-type') || '',
            buffer,
          };
        }
      } catch (error) {
        lastError = error;
        const retryable = error.retryable !== false && error.code !== 'too_large' && !String(error.code || '').startsWith('redirect_') && error.code !== 'too_many_redirects' && error.code !== 'invalid_url';
        if (!retryable || attempt === maxRetries) break;
        await new Promise((r) => setTimeout(r, Math.min(1500, 150 * 2 ** attempt)));
      } finally {
        clearTimeout(timer);
      }
    }
    throw lastError;
  }

  async #readCapped(response, limit) {
    if (!response.body) {
      const ab = await response.arrayBuffer();
      if (ab.byteLength > limit) {
        const err = new Error(`Asset exceeds maxBytes (${ab.byteLength} > ${limit})`);
        err.code = 'too_large';
        err.retryable = false;
        throw err;
      }
      return Buffer.from(ab);
    }
    const reader = response.body.getReader();
    const chunks = [];
    let size = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        const err = new Error(`Asset exceeds maxBytes (> ${limit})`);
        err.code = 'too_large';
        err.retryable = false;
        throw err;
      }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks, size);
  }

  async #assertAllowed(url, extra) {
    if (extra.checkRedirectPolicy === false) return;
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('unsupported protocol');
    } catch {
      throw requestError('invalid_url', `Invalid HTTP(S) URL: ${url}`);
    }
    if (!await this.isAllowed(url, { target: extra.target === true })) {
      const error = new Error(`URL blocked by robots.txt, include, or exclude policy: ${url}`);
      error.code = 'blocked_by_policy';
      throw error;
    }
  }

  async getText(url, extra = {}) {
    await this.#assertAllowed(url, extra);
    const res = await this.request(url, { maxBytes: this.options.maxTextBytes, ...extra });
    return { ...res, text: res.buffer.toString('utf8').replace(/^\uFEFF/, '') };
  }

  async getBuffer(url, extra = {}) {
    await this.#assertAllowed(url, extra);
    return this.request(url, extra);
  }

  async robotsRulesFor(url) {
    const u = new URL(url);
    const origin = u.origin;
    if (this.robotsCache.has(origin)) return this.robotsCache.get(origin);
    let rules = [];
    try {
      const res = await this.request(`${origin}/robots.txt`, {
        maxBytes: 256 * 1024,
        retries: 0,
        timeout: Math.min(5000, this.options.timeout),
        // Robots retrieval itself must not recursively invoke isAllowed().
        checkRedirectPolicy: false,
      });
      rules = parseRobots(res.buffer.toString('utf8'), this.options.userAgent || '*');
    } catch {
      this.robotsWarnings.push(limitation('robots_unavailable', `Could not read ${origin}/robots.txt`));
    }
    this.robotsCache.set(origin, rules);
    return rules;
  }

  async isAllowed(url, { target = false } = {}) {
    let parsed;
    try {
      parsed = new URL(url);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    } catch {
      return false;
    }
    if (this.options.sameDomain && this.options.rootOrigin && parsed.origin !== this.options.rootOrigin) return false;
    const includes = this.options.include || [];
    const excludes = this.options.exclude || [];
    // Include filters select discovered assets; they must not make the seed
    // page undiscoverable. An explicit exclude still applies to the seed too.
    if (includes.length && !target && !includes.some((re) => re.test(url))) return false;
    if (excludes.some((re) => re.test(url))) return false;
    if (!this.options.respectRobots) return true;
    try {
      const rules = await this.robotsRulesFor(url);
      return robotsAllows(rules, url);
    } catch {
      return true;
    }
  }
}
