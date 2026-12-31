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

export class HttpClient {
  constructor(options) {
    this.options = options;
    this.headers = {
      'User-Agent': options.userAgent,
      ...options.headers,
    };
    this.robotsCache = new Map();
    this.robotsWarnings = [];
  }

  /** Perform one HTTP request with timeout, retries, and a hard byte cap. */
  async request(url, { maxBytes, headers = {}, timeout, retries } = {}) {
    const limit = maxBytes ?? this.options.maxBytes;
    const attemptTimeout = timeout ?? this.options.timeout;
    const maxRetries = retries ?? this.options.retries;
    let lastError;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), attemptTimeout);
      try {
        const res = await fetch(url, {
          method: 'GET',
          redirect: 'follow',
          headers: { ...this.headers, ...headers },
          signal: controller.signal,
        });
        if (!res.ok) {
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
        return {
          url,
          finalUrl: res.url || url,
          status: res.status,
          headers: res.headers,
          contentType: res.headers.get('content-type') || '',
          buffer,
        };
      } catch (error) {
        lastError = error;
        const retryable = error.retryable !== false && error.code !== 'too_large';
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

  async getText(url, extra = {}) {
    const res = await this.request(url, { maxBytes: this.options.maxTextBytes, ...extra });
    return { ...res, text: res.buffer.toString('utf8').replace(/^\uFEFF/, '') };
  }

  async getBuffer(url, extra = {}) {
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
      });
      rules = parseRobots(res.buffer.toString('utf8'), this.options.userAgent);
    } catch {
      this.robotsWarnings.push(limitation('robots_unavailable', `Could not read ${origin}/robots.txt`));
    }
    this.robotsCache.set(origin, rules);
    return rules;
  }

  async isAllowed(url) {
    if (this.options.include.length && !this.options.include.some((re) => re.test(url))) return false;
    if (this.options.exclude.some((re) => re.test(url))) return false;
    if (!this.options.respectRobots) return true;
    try {
      const rules = await this.robotsRulesFor(url);
      return robotsAllows(rules, url);
    } catch {
      return true;
    }
  }
}
