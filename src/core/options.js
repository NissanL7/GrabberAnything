/**
 * Normalized option contract shared by the CLI, library, and MCP server.
 * All limits are explicit so agents can reason about coverage.
 */
export const VERSION = '0.5.3';

export const DEFAULTS = Object.freeze({
  outDir: './grabbed',
  concurrency: 8,
  timeout: 20000,
  retries: 2,
  maxPages: 20,
  maxDepth: 2,
  maxAssets: 500,
  /** Maximum bytes per single downloaded asset (default 100 MiB). */
  maxBytes: 100 * 1024 * 1024,
  /** Maximum bytes for HTML/CSS/JS text documents that are parsed. */
  maxTextBytes: 8 * 1024 * 1024,
  sameDomain: false,
  crawlPages: false,
  deepCss: true,
  deepJs: true,
  followManifests: true,
  sitemap: false,
  dryRun: false,
  resume: true,
  keepSource: true,
  respectRobots: true,
  /** Optional CDP websocket URL for capturing JS-rendered / WebGL traffic. */
  cdpUrl: null,
  /** Optional HAR 1.2 capture file (.har) whose request URLs are ingested like CDP captures. */
  harPath: null,
  /** How to handle non-GLB 3D formats: 'auto' uses external CLI converters when present. */
  converter: 'auto',
  types: null,
  include: [],
  exclude: [],
  headers: {},
  userAgent: `GrabberAnything/${VERSION} (+https://github.com/NissanL7/GrabberAnything)`,
  verbose: false,
});

export class OptionError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'OptionError';
    this.code = 'invalid_option';
    this.details = details;
  }
}

function asList(value) {
  if (value == null || value === '') return [];
  if (Array.isArray(value)) return value.map(String).filter(Boolean);
  return String(value).split(',').map((s) => s.trim()).filter(Boolean);
}

function asRegexList(value, option) {
  if (value == null || value === '') return [];
  const values = value instanceof RegExp ? [value] : (Array.isArray(value) ? value : String(value).split(','));
  return values.map((item) => item instanceof RegExp ? item : String(item).trim()).filter(Boolean).map((item) => {
    // normalizeOptions is deliberately idempotent: Grabber and the CLI both
    // normalize options, and an already-compiled RegExp must not become the
    // literal string "/pattern/i" on the second pass.
    if (item instanceof RegExp) return new RegExp(item.source, item.flags.replace(/[gy]/g, ''));
    try {
      return new RegExp(item, 'i');
    } catch (error) {
      throw new OptionError(`Invalid ${option} regular expression ${JSON.stringify(item)}: ${error.message}`, {
        option,
        value: item,
        cause: error.message,
      });
    }
  });
}

function asBool(value, fallback) {
  if (value == null) return fallback;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  const s = String(value).trim().toLowerCase();
  if (['false', '0', 'no', 'off'].includes(s)) return false;
  if (['true', '1', 'yes', 'on'].includes(s)) return true;
  return fallback;
}

function asPositiveInt(value, fallback, max = Number.MAX_SAFE_INTEGER) {
  if (value == null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.min(Math.floor(n), max);
}

function asByteLimit(value, fallback) {
  if (value == null || value === '') return fallback;
  const n = Number(value);
  // Small caps are useful for callers and tests. Zero and invalid values fall
  // back to the default rather than silently becoming a larger/different cap.
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.min(Math.floor(n), Number.MAX_SAFE_INTEGER);
}

export function normalizeOptions(input = {}) {
  if (input == null) input = {};
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new OptionError('Options must be an object', { option: 'options' });
  }
  const opts = { ...DEFAULTS, ...input };
  opts.concurrency = Math.max(1, asPositiveInt(opts.concurrency, DEFAULTS.concurrency, 32));
  opts.timeout = Math.max(500, asPositiveInt(opts.timeout, DEFAULTS.timeout, 300000));
  opts.retries = asPositiveInt(opts.retries, DEFAULTS.retries, 5);
  opts.maxPages = Math.max(1, asPositiveInt(opts.maxPages, DEFAULTS.maxPages, 500));
  opts.maxDepth = asPositiveInt(opts.maxDepth, DEFAULTS.maxDepth, 10);
  opts.maxAssets = Math.max(1, asPositiveInt(opts.maxAssets, DEFAULTS.maxAssets, 10000));
  opts.maxBytes = asByteLimit(opts.maxBytes, DEFAULTS.maxBytes);
  opts.maxTextBytes = asByteLimit(opts.maxTextBytes, DEFAULTS.maxTextBytes);
  opts.sameDomain = asBool(opts.sameDomain, false);
  opts.crawlPages = asBool(opts.crawlPages, false);
  opts.deepCss = asBool(opts.deepCss, true);
  opts.deepJs = asBool(opts.deepJs, true);
  opts.followManifests = asBool(opts.followManifests, true);
  opts.sitemap = asBool(opts.sitemap, false);
  opts.dryRun = asBool(opts.dryRun, false);
  opts.resume = asBool(opts.resume, true);
  opts.keepSource = asBool(opts.keepSource, true);
  opts.respectRobots = asBool(opts.respectRobots, true);
  opts.verbose = asBool(opts.verbose, false);
  opts.types = asList(opts.types).map((t) => t.trim().toLowerCase());
  opts.include = asRegexList(opts.include, 'include');
  opts.exclude = asRegexList(opts.exclude, 'exclude');
  opts.headers = opts.headers && typeof opts.headers === 'object' && !Array.isArray(opts.headers) ? { ...opts.headers } : {};
  if (opts.outDir == null || opts.outDir === '') opts.outDir = DEFAULTS.outDir;
  if (typeof opts.outDir !== 'string') throw new OptionError('outDir must be a string', { option: 'outDir' });
  if (opts.waitMs != null) opts.waitMs = Math.min(60000, asPositiveInt(opts.waitMs, 0, 60000));
  return opts;
}
