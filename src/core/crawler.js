import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { normalizeOptions, VERSION } from './options.js';
import { HttpClient, mapConcurrent } from './http.js';
import { evidence, evidenceIdFor, limitation } from './evidence.js';
import { relativeAssetPath, resolveInside } from './paths.js';
import { isHttpUrl, normalizeUrl } from '../utils/url.js';
import { classifyUrl, extensionOf, isModelFormat, sniff } from '../formats/detect.js';
import { convertModel } from '../formats/convert.js';
import {
  extractCssAssets,
  extractHtmlAssets,
  extractJsAssets,
  extractManifestAssets,
  extractSitemapUrls,
  matchesTypes,
  INBOX_API_RE,
} from '../discovery/extract.js';
import { captureWithCdp } from '../discovery/cdp.js';
import { extractHarEntries } from '../discovery/har.js';

const TEXT_PARSE_FORMATS = new Set(['css', 'js', 'gltf', 'json', 'mtl', 'xml', 'svg', 'dae', 'html', 'htm', 'eml', 'mbox', 'emlx']);

function errorInfo(error, fallback = 'request_failed') {
  const value = error || {};
  return { code: value.code || (value.status ? `http_${value.status}` : fallback), message: value.message || String(value) };
}

function withFormatLimitations(result, format, url) {
  const limitations = [];
  if (format === 'binz') {
    limitations.push({
      code: 'unsupported_model_format',
      message: `${url} is proprietary OSGJS/.binz data; the bytes can be archived, but GrabberAnything cannot decode them or produce GLB`,
      format,
      url,
    });
  } else if (format === 'unknown') {
    limitations.push({
      code: 'unknown_format',
      message: `${url} has an unidentified format; no GLB conversion will be attempted`,
      format,
      url,
    });
  }
  return limitations.length ? { ...result, limitations: [...(result.limitations || []), ...limitations] } : result;
}

async function exists(file) {
  try { await stat(file); return true; } catch { return false; }
}

async function writeAtomic(file, data) {
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
  await writeFile(temporary, data);
  await rename(temporary, file);
}

export class Grabber {
  constructor(input = {}) {
    this.options = normalizeOptions(input);
    this.client = new HttpClient(this.options);
    this.assets = new Map();
    this.pageQueue = [];
    this.queuedPages = new Set();
    this.visitedPages = new Set();
    this.visitedText = new Set();
    this.textCache = new Map();
    this.results = [];
    this.limitations = [];
    this.warnings = [];
    this.targetUrl = null;
    this.rootOrigin = null;
    this.targetError = null;
    this.fetchErrors = new Map();
    this.pagesFetched = 0;
    this.limitNotified = new Set();
  }

  /** Start a fresh target run while retaining the configured options/client. */
  resetRun() {
    this.assets.clear();
    this.pageQueue = [];
    this.queuedPages.clear();
    this.visitedPages.clear();
    this.visitedText.clear();
    this.textCache.clear();
    this.results = [];
    this.limitations = [];
    this.warnings = [];
    this.targetError = null;
    this.fetchErrors.clear();
    this.pagesFetched = 0;
    this.limitNotified.clear();
    this.manifestPath = null;
    this.client.robotsCache.clear();
    this.client.clearCookies?.();
    this.client.robotsWarnings.length = 0;
  }

  /** Referer of the page/resource that referenced this asset, like a browser. */
  sourceHeaders(record) {
    const referer = record?.sourceUrl && isHttpUrl(record.sourceUrl) ? record.sourceUrl : this.targetUrl;
    return referer && isHttpUrl(referer) ? { headers: { Referer: referer } } : {};
  }

  addLimitation(code, message, details = {}) {
    const key = `${code}:${message}`;
    if (this.limitNotified.has(key)) return;
    this.limitNotified.add(key);
    this.limitations.push(limitation(code, message, details));
  }

  async ingest(records, parentUrl, depth = 0) {
    for (const item of records || []) {
      const url = normalizeUrl(item.url, parentUrl);
      if (!url) continue;
      if (this.options.sameDomain && new URL(url).origin !== this.rootOrigin) {
        this.addLimitation('blocked_by_policy', `Cross-origin asset skipped by sameDomain: ${url}`, { url });
        continue;
      }
      const classified = classifyUrl(url);
      // Explicitly discovered opaque assets are retained as `other` records.
      // They are downloaded as bytes when selected, never mislabeled as GLB;
      // unknown/proprietary formats receive explicit limitations below.
      if (!await this.client.isAllowed(url)) {
        this.addLimitation('blocked_by_policy', `Not downloaded: ${url}`, { url, reason: 'robots.txt, include, or exclude policy' });
        continue;
      }
      const existing = this.assets.get(url);
      if (existing) {
        existing.sources = [...new Set([...(existing.sources || [existing.source]), item.source || `discovered:${parentUrl}`])];
        continue;
      }
      if (this.assets.size >= this.options.maxAssets) {
        this.addLimitation('asset_limit_reached', `Discovery stopped at maxAssets=${this.options.maxAssets}`);
        continue;
      }
      const record = {
        ...item,
        url,
        category: item.category && item.category !== 'page' ? item.category : classified.category,
        format: item.format && item.format !== 'unknown' ? item.format : classified.format,
        source: item.source || `discovered:${parentUrl}`,
        sourceUrl: item.sourceUrl || parentUrl,
        depth: item.depth ?? depth,
      };
      delete record.force;
      this.assets.set(url, record);
    }
  }

  async enqueuePage(rawUrl, depth = 0, source = 'page') {
    const url = normalizeUrl(rawUrl);
    if (!url || url === this.targetUrl || this.queuedPages.has(url) || this.visitedPages.has(url)) return;
    if (new URL(url).origin !== this.rootOrigin) return;
    const classified = classifyUrl(url);
    if (classified.category !== 'other' || classified.format !== 'unknown') return;
    if (this.pageQueue.length + this.visitedPages.size >= this.options.maxPages) {
      this.addLimitation('page_limit_reached', `Crawling stopped at maxPages=${this.options.maxPages}`);
      return;
    }
    if (!await this.client.isAllowed(url)) return;
    this.queuedPages.add(url);
    this.pageQueue.push({ url, depth, source });
  }

  async ingestSitemap(url, seen = new Set()) {
    if (seen.has(url) || !await this.client.isAllowed(url)) return;
    if (seen.size >= this.options.maxPages) {
      this.addLimitation('page_limit_reached', `Sitemap expansion stopped at maxPages=${this.options.maxPages}`);
      return;
    }
    seen.add(url);
    const response = await this.fetchText(url);
    if (!response) return;
    for (const location of extractSitemapUrls(response.text)) {
      let parsed;
      try { parsed = new URL(location); } catch { continue; }
      if (parsed.origin !== this.rootOrigin) continue;
      if (/(?:sitemap|siteindex)[^/]*\.xml$/i.test(parsed.pathname)) await this.ingestSitemap(location, seen);
      else await this.enqueuePage(location, 1, 'sitemap');
    }
  }

  async fetchText(url, extra = {}) {
    if (this.textCache.has(url)) return this.textCache.get(url);
    try {
      const response = await this.client.getText(url, extra);
      this.textCache.set(url, response);
      if (this.textCache.size > 32) this.textCache.delete(this.textCache.keys().next().value);
      return response;
    } catch (error) {
      this.textCache.set(url, null);
      if (this.textCache.size > 32) this.textCache.delete(this.textCache.keys().next().value);
      const info = errorInfo(error);
      this.fetchErrors.set(url, info);
      this.addLimitation(info.code, `Could not inspect ${url}: ${info.message}`, { url, operation: 'text_fetch', cause: info.code });
      return null;
    }
  }

  async processTextAssetUnsafe(record) {
    if (this.visitedText.has(record.url) || !TEXT_PARSE_FORMATS.has(record.format)) return;
    if (record.format === 'css' && !this.options.deepCss) return;
    if (record.format === 'js' && !this.options.deepJs) return;
    if (['gltf', 'json', 'mtl', 'xml', 'svg', 'dae', 'eml', 'mbox', 'emlx'].includes(record.format) && !this.options.followManifests) return;
    this.visitedText.add(record.url);
    const response = await this.fetchText(record.url, this.sourceHeaders(record));
    if (!response) return;
    const detected = sniff(response.buffer, record.url, response.contentType);
    const format = response.contentType.includes('text/html')
      ? 'html'
      : (record.format === 'unknown' || ['magic', 'content'].includes(detected.confidence)) ? detected.format : record.format;
    let found = [];
    let pages = [];
    if (format === 'html' || format === 'htm' || response.contentType.includes('text/html')) {
      const extracted = extractHtmlAssets(response.text, record.url, this.options);
      found = extracted.assets;
      pages = extracted.pages;
    } else if (format === 'css') {
      found = extractCssAssets(response.text, record.url, this.options);
    } else if (format === 'js') {
      found = extractJsAssets(response.text, record.url, this.options);
    } else if (format === 'gltf' || format === 'json' || format === 'xml' || format === 'svg' || format === 'dae' || format === 'eml' || format === 'mbox' || format === 'emlx') {
      // For messages the manifest fallback scans the raw text/HTML part for
      // href/src references (attachment links, inline images).
      found = extractManifestAssets(response.text, record.url, format, this.options);
    } else if (format === 'mtl') {
      const re = /^map_Kd\s+(.+)$/gim;
      let match;
      while ((match = re.exec(response.text))) {
        const value = match[1].trim().split(/\s+/).pop();
        found.push({ url: value, category: 'texture', format: extensionOf(value), source: `mtl:${record.url}`, sourceUrl: record.url });
      }
    }
    await this.ingest(found, record.url, record.depth + 1);
    if (this.options.crawlPages) for (const page of pages) await this.enqueuePage(page.url, page.depth, page.source);
  }

  async processTextAsset(record) {
    try {
      await this.processTextAssetUnsafe(record);
    } catch (error) {
      const info = errorInfo(error, 'text_parse_failed');
      this.addLimitation('text_parse_failed', `Could not parse ${record.url}: ${info.message}`, { url: record.url, cause: info.code });
    }
  }

  /**
   * Ingest URLs from a captured-evidence source (live CDP session or an
   * offline HAR recording). Known asset types become records directly;
   * extensionless inbox/JSON endpoints are recorded as JSON data so their
   * responses are parsed; anything else is only queued when crawling pages.
   */
  async ingestCapturedUrls(entries, source, target) {
    const records = [];
    let challengeSkipped = 0;
    let challengePlatformSeen = false;
    let pagesEnqueued = 0;
    for (const entry of entries) {
      const url = typeof entry === 'string' ? entry : entry?.url;
      if (!url || url === target) continue;
      let pathname;
      try { pathname = new URL(url).pathname; } catch { continue; }
      // Cloudflare bot-protection infrastructure (/cdn-cgi/...) is never
      // site content. When a headless/datacenter browser is challenged,
      // captures fill with challenge-platform scripts/styles/icons while
      // the actual app never loads (live-verified on temp-mail.org).
      // Skip those URLs as assets and report honestly below — the tool
      // does not solve bot challenges; the supported path is the user's
      // own browser session (HAR export or CDP attach to their profile).
      if (pathname.includes('/cdn-cgi/')) {
        challengeSkipped++;
        if (pathname.includes('challenge-platform')) challengePlatformSeen = true;
        continue;
      }
      const classified = classifyUrl(url);
      if (classified.category !== 'other' || classified.format !== 'unknown') {
        records.push({ url, source, sourceUrl: target, depth: 0 });
      } else if (INBOX_API_RE.test(pathname) || (entry && typeof entry === 'object' && String(entry.mimeType || '').includes('json'))) {
        records.push({ url, source, sourceUrl: target, depth: 0, category: 'data', format: 'json', keepUnknown: true });
      } else if (this.options.crawlPages) {
        await this.enqueuePage(url, 1, source);
        pagesEnqueued++;
      }
    }
    if (challengeSkipped > 0) {
      this.addLimitation('bot_challenge_assets_skipped', `${challengeSkipped} captured URL(s) under /cdn-cgi/ (Cloudflare infrastructure) were skipped as bot-protection assets, not site content`, { count: challengeSkipped, source });
      if (challengePlatformSeen && records.length === 0 && pagesEnqueued === 0) {
        this.addLimitation('bot_challenge', 'Captured traffic contains Cloudflare challenge-platform assets and no reachable application assets: the site served a bot-protection page instead of the app. Use your own browser session (HAR export from your normal browser, or CDP attached to your profile); GrabberAnything does not solve bot challenges.', { count: challengeSkipped, source });
      }
    }
    await this.ingest(records, target, 0);
  }

  async discover(targetUrl, extra = {}) {
    const target = normalizeUrl(targetUrl);
    if (!target) throw new Error(`Invalid HTTP(S) target URL: ${targetUrl}`);
    this.resetRun();
    this.targetUrl = target;
    this.rootOrigin = new URL(target).origin;
    this.targetError = null;
    this.fetchErrors.clear();
    this.options.rootOrigin = this.rootOrigin;
    this.client.options = this.options;
    if (extra.cdpUrl) this.options.cdpUrl = extra.cdpUrl;
    if (extra.waitMs != null) this.options.waitMs = extra.waitMs;

    if (this.options.cdpUrl) {
      const captured = await captureWithCdp(target, this.options.cdpUrl, this.options.waitMs || 5000);
      for (const warning of captured.limitations) this.warnings.push(warning);
      // A JS-shell inbox (temp-mail style) only works with the browser
      // session that created the mailbox. Import its cookies for this run
      // (your own browser, your own session) unless the user set one.
      const hasCookieHeader = Object.keys(this.options.headers || {}).some((key) => key.toLowerCase() === 'cookie');
      if (captured.cookies && !hasCookieHeader) {
        this.options.headers = { ...this.options.headers, Cookie: captured.cookies };
        this.client.headers = { ...this.client.headers, Cookie: captured.cookies };
      }
      await this.ingestCapturedUrls(captured.urls, 'cdp', target);
    }

    if (this.options.harPath) {
      // Offline recorded evidence (HAR exported from the user's own browser)
      // is ingested exactly like a live CDP capture.
      try {
        const harFile = path.resolve(this.options.harPath);
        const harStat = await stat(harFile);
        if (harStat.size > 32 * 1024 * 1024) {
          const error = new Error(`HAR capture exceeds the 32 MiB import cap (${harStat.size} bytes)`);
          error.code = 'har_too_large';
          throw error;
        }
        const { entries, total, truncated, connectCount } = extractHarEntries(await readFile(harFile, 'utf8'));
        this.harInfo = { entriesIngested: entries.length, totalEntries: total, truncated, connectEntries: connectCount };
        if (truncated) this.addLimitation('har_truncated', 'HAR capture exceeded the entry cap; only the first entries were ingested');
        if (entries.length === 0 && connectCount > 0) {
          this.addLimitation('har_connect_only', 'HAR capture contains only CONNECT tunnels and no decrypted HTTP requests: HTTPS decryption was not active while recording. Enable HTTPS capture in your recorder app (install and trust its CA certificate), reopen the site, and export again — a usable HAR shows GET/POST entries with paths, not only CONNECT.', { connectEntries: connectCount });
        }
        await this.ingestCapturedUrls(entries, 'har', target);
      } catch (error) {
        const info = errorInfo(error, 'har_import_failed');
        this.addLimitation(info.code, `Could not import HAR capture ${this.options.harPath}: ${info.message}`, { cause: info.code });
      }
    }

    if (this.options.sitemap) await this.ingestSitemap(`${this.rootOrigin}/sitemap.xml`);

    this.queuedPages.add(target);
    this.pageQueue.push({ url: target, depth: 0, source: 'target' });
    while (this.pageQueue.length && this.pagesFetched < this.options.maxPages) {
      const page = this.pageQueue.shift();
      if (this.visitedPages.has(page.url)) continue;
      if (!await this.client.isAllowed(page.url, { target: page.url === target })) {
        if (page.url === target) this.targetError = { code: 'blocked_by_policy', message: `Target blocked by policy: ${page.url}`, url: page.url };
        this.addLimitation('blocked_by_policy', `Page not fetched: ${page.url}`, { url: page.url });
        continue;
      }
      const response = await this.fetchText(page.url, { target: page.url === target });
      if (!response) {
        if (page.url === target) {
          const info = this.fetchErrors.get(page.url) || { code: 'request_failed', message: `Could not fetch target ${page.url}` };
          this.targetError = { ...info, url: page.url };
        }
        continue;
      }
      this.visitedPages.add(page.url);
      this.pagesFetched++;
      if (response.buffer.length === 0) {
        const info = {
          code: 'empty_response',
          message: `Empty HTTP ${response.status} response for ${page.url}; there is no page content to inspect`,
          status: response.status,
          url: page.url,
        };
        this.fetchErrors.set(page.url, info);
        this.addLimitation(info.code, info.message, { url: page.url, operation: 'text_fetch', cause: info.code });
        if (page.url === target) this.targetError = info;
        continue;
      }
      try {
        const extracted = extractHtmlAssets(response.text, page.url, this.options);
        await this.ingest(extracted.assets, page.url, page.depth);
        if (this.options.crawlPages && page.depth < this.options.maxDepth) {
          for (const linked of extracted.pages) await this.enqueuePage(linked.url, page.depth + 1, linked.source);
        }
      } catch (error) {
        const info = errorInfo(error, 'html_parse_failed');
        this.addLimitation(info.code, `Could not parse ${page.url}: ${info.message}`, { url: page.url, operation: 'html_parse' });
        if (page.url === target) this.targetError = { ...info, url: page.url };
      }
    }

    // Map iteration includes entries appended by nested CSS/JS/manifest parsing.
    for (const record of this.assets.values()) await this.processTextAsset(record);
    this.warnings.push(...this.client.robotsWarnings);
    return {
      ok: !this.targetError,
      ...(this.targetError ? { error: this.targetError } : {}),
      targetUrl: target,
      assets: [...this.assets.values()],
      pages: [...this.visitedPages],
      pagesFetched: this.pagesFetched,
      limitations: this.limitations,
      warnings: this.warnings,
    };
  }

  selectedAssets() {
    return [...this.assets.values()].filter((record) => matchesTypes(record.category, this.options.types));
  }

  async loadBuffer(url) {
    if (!isHttpUrl(url)) {
      const error = new Error(`Dependency must use HTTP(S): ${url}`);
      error.code = 'dependency_scheme_blocked';
      throw error;
    }
    if (!await this.client.isAllowed(url)) {
      const error = new Error(`Dependency blocked by policy: ${url}`);
      error.code = 'dependency_blocked';
      throw error;
    }
    return this.client.getBuffer(url);
  }

  async loadText(url) {
    if (!isHttpUrl(url)) {
      const error = new Error(`Dependency must use HTTP(S): ${url}`);
      error.code = 'dependency_scheme_blocked';
      throw error;
    }
    if (!await this.client.isAllowed(url)) {
      const error = new Error(`Dependency blocked by policy: ${url}`);
      error.code = 'dependency_blocked';
      throw error;
    }
    return this.client.getText(url);
  }

  async downloadOne(record) {
    const base = { url: record.url, category: record.category, sourceFormat: record.format, source: record.source };
    const initialExtension = extensionOf(record.url) || (record.format === 'unknown' ? 'bin' : record.format);
    let outputRelative = relativeAssetPath(record.url, isModelFormat(record.format) ? 'model' : record.category, isModelFormat(record.format) ? 'glb' : initialExtension);
    let outputAbsolute = resolveInside(this.options.outDir, outputRelative);
    if (this.options.dryRun) return withFormatLimitations({ ...base, status: 'planned', path: outputRelative }, record.format, record.url);
    if (this.options.resume && await exists(outputAbsolute)) {
      const info = await stat(outputAbsolute);
      return withFormatLimitations({ ...base, status: 'skipped', path: outputRelative, bytes: info.size }, record.format, record.url);
    }
    let response;
    try {
      response = await this.client.getBuffer(record.url, this.sourceHeaders(record));
    } catch (error) {
      return { ...base, status: 'failed', error: errorInfo(error) };
    }
    const detected = sniff(response.buffer, response.finalUrl || record.url, response.contentType);
    const actualFormat = detected.format !== 'unknown' ? detected.format : (record.format !== 'unknown' ? record.format : 'unknown');
    const detectionOverrides = ['magic', 'content', 'mime'].includes(detected.confidence) && detected.format !== 'unknown';
    const actualCategory = detectionOverrides && detected.category !== 'other' ? detected.category : record.category;
    const contentExtension = detectionOverrides ? detected.format : '';
    const actualExtension = contentExtension || extensionOf(response.finalUrl || record.url) || initialExtension || 'bin';
    const isDependency = record.role === 'gltf-buffer' || record.role === 'gltf-image';
    const isModel = !isDependency && (isModelFormat(actualFormat) || (record.category === 'model' && !detectionOverrides));
    const sourceRelative = relativeAssetPath(record.url, 'source', actualExtension === 'unknown' ? 'bin' : actualExtension);
    const sourceAbsolute = resolveInside(this.options.outDir, sourceRelative);

    if (isModel) {
      try {
        const converted = await convertModel(response.buffer, response.finalUrl || record.url, {
          ...this.options,
          format: actualFormat,
          contentType: response.contentType,
          loadBuffer: (url) => this.loadBuffer(url),
          loadText: (url) => this.loadText(url),
        });
        outputRelative = relativeAssetPath(record.url, 'model', 'glb');
        outputAbsolute = resolveInside(this.options.outDir, outputRelative);
        if (this.options.keepSource && actualFormat !== 'glb') await writeAtomic(sourceAbsolute, response.buffer);
        await writeAtomic(outputAbsolute, converted.glb);
        return withFormatLimitations({
          ...base,
          category: 'model',
          sourceFormat: actualFormat,
          outputFormat: 'glb',
          status: converted.alreadyGlb ? 'downloaded' : 'converted',
          path: outputRelative,
          ...(this.options.keepSource && actualFormat !== 'glb' ? { sourcePath: sourceRelative } : {}),
          bytes: converted.glb.length,
          sourceBytes: response.buffer.length,
          sha256: createHash('sha256').update(converted.glb).digest('hex'),
          facts: converted.facts || null,
          limitations: converted.limitations || [],
          warnings: converted.warnings || [],
        }, actualFormat, record.url);
      } catch (error) {
        // Preserve the original even when no converter is available.
        await writeAtomic(sourceAbsolute, response.buffer);
        return withFormatLimitations({
          ...base,
          sourceFormat: actualFormat,
          status: 'saved-source',
          path: sourceRelative,
          sourceBytes: response.buffer.length,
          error: errorInfo(error, 'conversion_failed'),
          limitations: [{ code: error.code || 'conversion_failed', message: error.message || String(error) }],
        }, actualFormat, record.url);
      }
    }

    const category = actualCategory === 'other' ? 'other' : actualCategory;
    const extension = actualExtension === 'unknown' ? 'bin' : actualExtension;
    outputRelative = relativeAssetPath(record.url, category, extension);
    outputAbsolute = resolveInside(this.options.outDir, outputRelative);
    await writeAtomic(outputAbsolute, response.buffer);
    return withFormatLimitations({
      ...base,
      category,
      sourceFormat: actualFormat,
      outputFormat: extension,
      status: 'downloaded',
      path: outputRelative,
      bytes: response.buffer.length,
      sha256: createHash('sha256').update(response.buffer).digest('hex'),
    }, actualFormat, record.url);
  }

  async download() {
    const selected = this.selectedAssets();
    const settled = await mapConcurrent(selected, this.options.concurrency, (record) => this.downloadOne(record));
    this.results = settled.map((result, index) => {
      if (result.ok) return result.value;
      return { url: selected[index].url, category: selected[index].category, status: 'failed', error: errorInfo(result.error) };
    });
    for (const result of this.results) {
      for (const item of result.limitations || []) {
        this.addLimitation(item.code || 'asset_limitation', item.message || 'Asset limitation', { url: result.url, path: result.path });
      }
      for (const warning of result.warnings || []) this.warnings.push({ ...warning, url: result.url });
    }
    await this.writeManifest();
    return this.results;
  }

  safeOptions() {
    return {
      ...this.options,
      headers: undefined,
      include: this.options.include.map((re) => re.source),
      exclude: this.options.exclude.map((re) => re.source),
    };
  }

  operationStatus() {
    if (this.targetError) return { ok: false, error: this.targetError };
    const failed = this.results.filter((result) => result.status === 'failed' || result.status === 'saved-source');
    if (failed.length) {
      const first = failed[0];
      return {
        ok: false,
        error: {
          code: failed.length === 1 ? (first.error?.code || (first.status === 'saved-source' ? 'conversion_failed' : 'asset_download_failed')) : 'asset_download_failed',
          message: `${failed.length} selected asset${failed.length === 1 ? '' : 's'} could not be completed`,
          assets: failed.map((result) => ({ url: result.url, status: result.status, error: result.error })),
        },
      };
    }
    return { ok: true };
  }

  allWarnings() {
    const seen = new Set();
    const warnings = [];
    for (const warning of [...this.warnings, ...this.client.robotsWarnings]) {
      const key = `${warning.code || ''}:${warning.message || ''}:${warning.url || ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      warnings.push(warning);
    }
    return warnings;
  }

  async writeManifest() {
    const manifestPath = path.join(path.resolve(this.options.outDir), 'manifest.json');
    const status = this.operationStatus();
    const manifest = {
      schema: 'grabberanything/manifest/v1',
      evidenceId: evidenceIdFor('grab_assets', this.targetUrl, { assets: this.results, discovered: [...this.assets.values()] }),
      provenance: { tool: 'grabberanything', version: VERSION, node: process.version },
      generatedAt: new Date().toISOString(),
      ok: status.ok,
      ...(status.error ? { error: status.error } : {}),
      targetUrl: this.targetUrl,
      options: this.safeOptions(),
      stats: this.stats(),
      assets: this.results,
      discovered: [...this.assets.values()],
      pages: [...this.visitedPages],
      limitations: this.limitations,
      warnings: this.allWarnings(),
    };
    await writeAtomic(manifestPath, JSON.stringify(manifest, null, 2));
    this.manifestPath = manifestPath;
    return manifestPath;
  }

  stats() {
    const counts = {};
    for (const result of this.results) counts[result.status] = (counts[result.status] || 0) + 1;
    return {
      discovered: this.assets.size,
      selected: this.selectedAssets().length,
      pagesFetched: this.pagesFetched,
      results: this.results.length,
      byStatus: counts,
      limitations: this.limitations.length,
      ...(this.harInfo ? { har: this.harInfo } : {}),
    };
  }

  result(operation = 'grab_assets') {
    const status = this.operationStatus();
    const result = evidence(operation, this.targetUrl, {
      outputDir: path.resolve(this.options.outDir),
      manifestPath: this.manifestPath || null,
      assets: this.results,
      discovered: [...this.assets.values()],
      pages: [...this.visitedPages],
      stats: this.stats(),
      limitations: this.limitations,
      warnings: this.allWarnings(),
      options: this.safeOptions(),
    }, { limitations: this.limitations, warnings: this.allWarnings(), stats: this.stats() });
    if (!status.ok) {
      result.ok = false;
      result.error = status.error;
    }
    return result;
  }

  async run(targetUrl) {
    await this.discover(targetUrl);
    await this.download();
    return this.result();
  }

  async grabUrl(url) {
    const target = normalizeUrl(url);
    if (!target) throw new Error(`Invalid HTTP(S) asset URL: ${url}`);
    this.resetRun();
    this.targetUrl = target;
    this.rootOrigin = new URL(target).origin;
    this.targetError = null;
    this.fetchErrors.clear();
    this.options.rootOrigin = this.rootOrigin;
    this.client.options = this.options;
    const classified = classifyUrl(target);
    await this.ingest([{ url: target, category: classified.category, format: classified.format, source: 'direct', sourceUrl: target, force: true }], target, 0);
    if (!this.assets.has(target)) this.targetError = { code: 'blocked_by_policy', message: `Target blocked by policy: ${target}`, url: target };
    await this.download();
    return this.result('grab_url');
  }
}

export async function grab(targetUrl, options = {}) {
  return new Grabber(options).run(targetUrl);
}

export async function discover(targetUrl, options = {}) {
  const grabber = new Grabber({ ...options, dryRun: true });
  const result = await grabber.discover(targetUrl);
  const envelope = evidence('discover_assets', result.targetUrl, result, { limitations: result.limitations, warnings: result.warnings, stats: { discovered: result.assets.length, pagesFetched: result.pagesFetched } });
  if (!result.ok) {
    envelope.ok = false;
    envelope.error = result.error;
  }
  return envelope;
}

export async function grabUrl(url, options = {}) {
  return new Grabber(options).grabUrl(url);
}
