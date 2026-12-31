import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { normalizeOptions } from './options.js';
import { HttpClient, mapConcurrent } from './http.js';
import { evidence, limitation } from './evidence.js';
import { relativeAssetPath, resolveInside } from './paths.js';
import { normalizeUrl } from '../utils/url.js';
import { classifyUrl, extensionOf, isModelFormat, sniff } from '../formats/detect.js';
import { convertModel } from '../formats/convert.js';
import {
  extractCssAssets,
  extractHtmlAssets,
  extractJsAssets,
  extractManifestAssets,
  extractSitemapUrls,
  matchesTypes,
} from '../discovery/extract.js';
import { captureWithCdp } from '../discovery/cdp.js';

const TEXT_PARSE_FORMATS = new Set(['css', 'js', 'gltf', 'json', 'mtl', 'xml', 'svg', 'dae', 'html', 'htm']);

function errorInfo(error) {
  return { code: error.code || (error.status ? `http_${error.status}` : 'request_failed'), message: error.message };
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
    this.pagesFetched = 0;
    this.limitNotified = new Set();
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
      if (this.options.sameDomain && new URL(url).origin !== this.rootOrigin) continue;
      const classified = classifyUrl(url);
      const force = item.force === true || item.role === 'gltf-buffer';
      if (!force && classified.category === 'other' && classified.format === 'unknown') continue;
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

  async fetchText(url) {
    if (this.textCache.has(url)) return this.textCache.get(url);
    try {
      const response = await this.client.getText(url);
      this.textCache.set(url, response);
      if (this.textCache.size > 32) this.textCache.delete(this.textCache.keys().next().value);
      return response;
    } catch (error) {
      this.textCache.set(url, null);
      if (this.textCache.size > 32) this.textCache.delete(this.textCache.keys().next().value);
      this.addLimitation('text_fetch_failed', `Could not inspect ${url}: ${error.message}`, { url, ...errorInfo(error) });
      return null;
    }
  }

  async processTextAsset(record) {
    if (this.visitedText.has(record.url) || !TEXT_PARSE_FORMATS.has(record.format)) return;
    if (record.format === 'css' && !this.options.deepCss) return;
    if (record.format === 'js' && !this.options.deepJs) return;
    if (['gltf', 'json', 'mtl', 'xml', 'svg', 'dae'].includes(record.format) && !this.options.followManifests) return;
    this.visitedText.add(record.url);
    const response = await this.fetchText(record.url);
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
    } else if (format === 'gltf' || format === 'json' || format === 'xml' || format === 'svg' || format === 'dae') {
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

  async discover(targetUrl, extra = {}) {
    const target = normalizeUrl(targetUrl);
    if (!target) throw new Error(`Invalid HTTP(S) target URL: ${targetUrl}`);
    this.targetUrl = target;
    this.rootOrigin = new URL(target).origin;
    this.options.rootOrigin = this.rootOrigin;
    this.client.options = this.options;
    if (extra.cdpUrl) this.options.cdpUrl = extra.cdpUrl;
    if (extra.waitMs != null) this.options.waitMs = extra.waitMs;

    if (this.options.cdpUrl) {
      const captured = await captureWithCdp(target, this.options.cdpUrl, this.options.waitMs || 5000);
      for (const warning of captured.limitations) this.warnings.push(warning);
      const records = [];
      for (const url of captured.urls) {
        if (url === target) continue;
        const classified = classifyUrl(url);
        if (classified.category !== 'other' || classified.format !== 'unknown') {
          records.push({ url, source: 'cdp', sourceUrl: target, depth: 0 });
        } else if (this.options.crawlPages) {
          await this.enqueuePage(url, 1, 'cdp');
        }
      }
      await this.ingest(records, target, 0);
    }

    if (this.options.sitemap) await this.ingestSitemap(`${this.rootOrigin}/sitemap.xml`);

    this.queuedPages.add(target);
    this.pageQueue.push({ url: target, depth: 0, source: 'target' });
    while (this.pageQueue.length && this.pagesFetched < this.options.maxPages) {
      const page = this.pageQueue.shift();
      if (this.visitedPages.has(page.url)) continue;
      if (!await this.client.isAllowed(page.url)) continue;
      const response = await this.fetchText(page.url);
      if (!response) continue;
      this.visitedPages.add(page.url);
      this.pagesFetched++;
      const extracted = extractHtmlAssets(response.text, page.url, this.options);
      await this.ingest(extracted.assets, page.url, page.depth);
      if (this.options.crawlPages && page.depth < this.options.maxDepth) {
        for (const linked of extracted.pages) await this.enqueuePage(linked.url, page.depth + 1, linked.source);
      }
    }

    // Map iteration includes entries appended by nested CSS/JS/manifest parsing.
    for (const record of this.assets.values()) await this.processTextAsset(record);
    this.warnings.push(...this.client.robotsWarnings);
    return {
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
    if (!await this.client.isAllowed(url)) throw new Error(`Dependency blocked by policy: ${url}`);
    return this.client.getBuffer(url);
  }

  async loadText(url) {
    if (!await this.client.isAllowed(url)) throw new Error(`Dependency blocked by policy: ${url}`);
    return this.client.getText(url);
  }

  async downloadOne(record) {
    const base = { url: record.url, category: record.category, sourceFormat: record.format, source: record.source };
    const initialExtension = extensionOf(record.url) || (record.format === 'unknown' ? 'bin' : record.format);
    let outputRelative = relativeAssetPath(record.url, isModelFormat(record.format) ? 'model' : record.category, isModelFormat(record.format) ? 'glb' : initialExtension);
    let outputAbsolute = resolveInside(this.options.outDir, outputRelative);
    if (this.options.dryRun) return { ...base, status: 'planned', path: outputRelative };
    if (this.options.resume && await exists(outputAbsolute)) {
      const info = await stat(outputAbsolute);
      return { ...base, status: 'skipped', path: outputRelative, bytes: info.size };
    }
    let response;
    try {
      response = await this.client.getBuffer(record.url);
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
        return {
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
        };
      } catch (error) {
        // Preserve the original even when no converter is available.
        await writeAtomic(sourceAbsolute, response.buffer);
        return {
          ...base,
          sourceFormat: actualFormat,
          status: 'saved-source',
          path: sourceRelative,
          sourceBytes: response.buffer.length,
          error: errorInfo(error),
          limitations: [{ code: error.code || 'conversion_failed', message: error.message }],
        };
      }
    }

    const category = actualCategory === 'other' ? 'other' : actualCategory;
    const extension = actualExtension === 'unknown' ? 'bin' : actualExtension;
    outputRelative = relativeAssetPath(record.url, category, extension);
    outputAbsolute = resolveInside(this.options.outDir, outputRelative);
    await writeAtomic(outputAbsolute, response.buffer);
    return {
      ...base,
      category,
      sourceFormat: actualFormat,
      outputFormat: extension,
      status: 'downloaded',
      path: outputRelative,
      bytes: response.buffer.length,
      sha256: createHash('sha256').update(response.buffer).digest('hex'),
    };
  }

  async download() {
    const selected = this.selectedAssets();
    const settled = await mapConcurrent(selected, this.options.concurrency, (record) => this.downloadOne(record));
    this.results = settled.map((result, index) => {
      if (result.ok) return result.value;
      return { url: selected[index].url, category: selected[index].category, status: 'failed', error: errorInfo(result.error) };
    });
    await this.writeManifest();
    return this.results;
  }

  safeOptions() {
    return {
      ...this.options,
      headers: undefined,
      include: this.options.include.map(String),
      exclude: this.options.exclude.map(String),
    };
  }

  async writeManifest() {
    const manifestPath = path.join(path.resolve(this.options.outDir), 'manifest.json');
    const manifest = {
      schema: 'grabberanything/manifest/v1',
      generatedAt: new Date().toISOString(),
      targetUrl: this.targetUrl,
      options: this.safeOptions(),
      stats: this.stats(),
      assets: this.results,
      discovered: [...this.assets.values()],
      pages: [...this.visitedPages],
      limitations: this.limitations,
      warnings: [...this.warnings, ...this.client.robotsWarnings],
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
    };
  }

  result(operation = 'grab_assets') {
    return evidence(operation, this.targetUrl, {
      outputDir: path.resolve(this.options.outDir),
      manifestPath: this.manifestPath || null,
      assets: this.results,
      discovered: [...this.assets.values()],
      pages: [...this.visitedPages],
      stats: this.stats(),
      limitations: this.limitations,
      warnings: [...this.warnings, ...this.client.robotsWarnings],
      options: this.safeOptions(),
    }, { limitations: this.limitations, warnings: this.warnings, stats: this.stats() });
  }

  async run(targetUrl) {
    await this.discover(targetUrl);
    await this.download();
    return this.result();
  }

  async grabUrl(url) {
    const target = normalizeUrl(url);
    if (!target) throw new Error(`Invalid HTTP(S) asset URL: ${url}`);
    this.targetUrl = target;
    this.rootOrigin = new URL(target).origin;
    this.options.rootOrigin = this.rootOrigin;
    this.client.options = this.options;
    const classified = classifyUrl(target);
    await this.ingest([{ url: target, category: classified.category, format: classified.format, source: 'direct', sourceUrl: target, force: true }], target, 0);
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
  return evidence('discover_assets', result.targetUrl, result, { limitations: result.limitations, warnings: result.warnings, stats: { discovered: result.assets.length, pagesFetched: result.pagesFetched } });
}

export async function grabUrl(url, options = {}) {
  return new Grabber(options).grabUrl(url);
}
