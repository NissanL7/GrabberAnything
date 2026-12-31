/**
 * Normalized option contract shared by the CLI, library, and MCP server.
 * All limits are explicit so agents can reason about coverage.
 */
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
  /** How to handle non-GLB 3D formats: 'auto' uses external CLI converters when present. */
  converter: 'auto',
  types: null,
  include: [],
  exclude: [],
  headers: {},
  userAgent: 'GrabberAnything/0.1 (+https://github.com/NissanL7/GrabberAnything)',
  verbose: false,
});

function asList(value) {
  if (value == null || value === '') return [];
  if (Array.isArray(value)) return value.map(String).filter(Boolean);
  return String(value).split(',').map((s) => s.trim()).filter(Boolean);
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

export function normalizeOptions(input = {}) {
  const opts = { ...DEFAULTS, ...input };
  opts.concurrency = Math.max(1, asPositiveInt(opts.concurrency, DEFAULTS.concurrency, 32));
  opts.timeout = Math.max(500, asPositiveInt(opts.timeout, DEFAULTS.timeout, 300000));
  opts.retries = asPositiveInt(opts.retries, DEFAULTS.retries, 5);
  opts.maxPages = Math.max(1, asPositiveInt(opts.maxPages, DEFAULTS.maxPages, 500));
  opts.maxDepth = Math.max(0, asPositiveInt(opts.maxDepth, DEFAULTS.maxDepth, 10));
  opts.maxAssets = Math.max(1, asPositiveInt(opts.maxAssets, DEFAULTS.maxAssets, 10000));
  opts.maxBytes = Math.max(1024, asPositiveInt(opts.maxBytes, DEFAULTS.maxBytes));
  opts.maxTextBytes = Math.max(1024, asPositiveInt(opts.maxTextBytes, DEFAULTS.maxTextBytes));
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
  opts.include = asList(opts.include).map((s) => new RegExp(s, 'i'));
  opts.exclude = asList(opts.exclude).map((s) => new RegExp(s, 'i'));
  opts.headers = opts.headers && typeof opts.headers === 'object' ? { ...opts.headers } : {};
  if (opts.outDir == null || opts.outDir === '') opts.outDir = DEFAULTS.outDir;
  return opts;
}
