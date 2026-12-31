#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { grab, discover, grabUrl } from './core/crawler.js';
import { convertTarget, formatCatalog, inspectTarget } from './core/target.js';
import { normalizeOptions } from './core/options.js';

const HELP = `# GrabberAnything — grab web assets and normalize 3D models to GLB

Usage:
  ga grab <url> [options]       Discover and download assets from a website
  ga discover <url> [options]   List discovered assets without downloading
  ga grab-url <url> [options]   Download one asset URL (models become GLB)
  ga inspect <url-or-file>      Inspect GLB/glTF/OBJ/STL/PLY metadata
  ga convert <url-or-file> [-o out.glb]
  ga formats                    List native and external format support
  ga doctor                     Check runtime and optional converters
  ga mcp                        Run the MCP stdio server

Options:
  -o, --out <dir>               Output directory (default: ./grabbed)
  -t, --types <list>            model,texture,image,audio,video,font,style,script,data,document,archive,email,mail,message,all
  -c, --concurrency <n>         Parallel downloads (default: 8)
      --crawl-pages             Follow same-origin HTML links
      --max-pages <n>           Maximum crawled pages (default: 20)
      --max-depth <n>           Maximum crawl depth (default: 2)
      --max-assets <n>          Discovery cap (default: 500)
      --max-bytes <n>           Per-file byte cap (default: 104857600)
      --max-text-bytes <n>      Parsed text-document cap (default: 8388608)
      --same-domain             Only discover same-origin assets and redirects
      --no-deep-css             Do not parse downloaded CSS
      --no-deep-js              Do not parse downloaded JavaScript
      --no-manifests            Do not follow glTF/JSON/XML manifests
      --sitemap                 Also enqueue URLs from /sitemap.xml
      --include <regex>         Include matching discovered URLs (repeatable/comma-separated)
      --exclude <regex>         Exclude matching URLs (including the seed)
      --cdp-url <ws-url>        Capture JS/WebGL requests through Chrome DevTools Protocol
      --wait <ms>               CDP capture wait time (default: 5000)
      --header <name: value>   Extra request header (repeatable; e.g. "Cookie: ..." for your own session)
      --timeout <ms>            Request timeout (default: 20000)
      --retries <n>             Retry count (default: 2)
      --dry-run                 List planned downloads
      --no-resume               Download even when output exists
      --no-keep-source          Do not retain source files after conversion
      --no-robots               Do not enforce robots.txt
      --converter <auto|assimp|none>
  -v, --verbose                 Show discovery details
      --json                    Emit machine-readable JSON
  -h, --help                    Show this help

Only grab assets you own or are authorized to archive. See DISCLAIMER.md.
`;

const VALUE_FLAGS = new Map(Object.entries({
  '-o': 'outDir', '--out': 'outDir', '-t': 'types', '--types': 'types',
  '-c': 'concurrency', '--concurrency': 'concurrency', '--max-pages': 'maxPages',
  '--max-depth': 'maxDepth', '--max-assets': 'maxAssets', '--max-bytes': 'maxBytes', '--max-text-bytes': 'maxTextBytes',
  '--timeout': 'timeout', '--retries': 'retries', '--include': 'include', '--exclude': 'exclude',
  '--cdp-url': 'cdpUrl', '--wait': 'waitMs', '--converter': 'converter', '--user-agent': 'userAgent', '--header': '__headers',
}));
const BOOL_FLAGS = new Map(Object.entries({
  '--crawl-pages': 'crawlPages', '--same-domain': 'sameDomain', '--sitemap': 'sitemap',
  '--dry-run': 'dryRun', '--verbose': 'verbose', '-v': 'verbose', '--json': 'json',
  '--no-deep-css': 'deepCss', '--no-deep-js': 'deepJs', '--no-manifests': 'followManifests',
  '--no-resume': 'resume', '--no-keep-source': 'keepSource', '--no-robots': 'respectRobots',
}));

function booleanFlagValue(flag, value) {
  const normalized = String(value).trim().toLowerCase();
  let parsed;
  if (['true', '1', 'yes', 'on'].includes(normalized)) parsed = true;
  else if (['false', '0', 'no', 'off'].includes(normalized)) parsed = false;
  else throw new Error(`Invalid boolean value for ${flag}: ${value}`);
  return flag.startsWith('--no-') ? !parsed : parsed;
}

function setValueOption(options, key, value) {
  if ((key === 'include' || key === 'exclude' || key === '__headers') && options[key] !== undefined) {
    options[key] = [...(Array.isArray(options[key]) ? options[key] : [options[key]]), value];
  } else options[key] = value;
}

export function parseArgs(argv) {
  const command = argv[0] && !argv[0].startsWith('-') ? argv[0] : 'help';
  const args = command === 'help' ? argv : argv.slice(1);
  const options = {};
  const positional = [];
  let json = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '-h' || arg === '--help') return { command: 'help', options, positional };
    if (arg === '--json') { json = true; continue; }
    if (arg.startsWith('--') && arg.includes('=')) {
      const [flag, ...rest] = arg.split('=');
      const value = rest.join('=');
      if (flag === '--json') json = booleanFlagValue(flag, value);
      else if (VALUE_FLAGS.has(flag)) setValueOption(options, VALUE_FLAGS.get(flag), value);
      else if (BOOL_FLAGS.has(flag)) options[BOOL_FLAGS.get(flag)] = booleanFlagValue(flag, value);
      else throw new Error(`Unknown option ${flag}`);
      continue;
    }
    if (VALUE_FLAGS.has(arg)) {
      if (i + 1 >= args.length) throw new Error(`Missing value for ${arg}`);
      setValueOption(options, VALUE_FLAGS.get(arg), args[++i]);
      continue;
    }
    if (BOOL_FLAGS.has(arg)) {
      let value = true;
      if (arg.startsWith('--no-')) value = false;
      options[BOOL_FLAGS.get(arg)] = value;
      continue;
    }
    if (arg.startsWith('-')) throw new Error(`Unknown option ${arg}`);
    positional.push(arg);
  }
  const splitList = (value) => (Array.isArray(value) ? value : [value]).flatMap((item) => String(item).split(',')).map((item) => item.trim()).filter(Boolean);
  if (options.include) options.include = splitList(options.include);
  if (options.exclude) options.exclude = splitList(options.exclude);
  if (options.__headers) {
    const headers = {};
    for (const raw of options.__headers) {
      const idx = String(raw).indexOf(':');
      if (idx < 1) throw new Error(`Invalid --header (expected "Name: value"): ${raw}`);
      headers[String(raw).slice(0, idx).trim()] = String(raw).slice(idx + 1).trim();
    }
    options.headers = { ...(options.headers || {}), ...headers };
    delete options.__headers;
  }
  if (options.waitMs != null) options.waitMs = Number(options.waitMs);
  return { command, options: { ...options, json }, positional };
}

function print(result, json = false) {
  if (json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (result.ok === false) {
    console.error(result.error?.message || 'Operation failed');
    return;
  }
  if (result.data?.assets) {
    for (const asset of result.data.assets) {
      // Download results carry a status; bare discovery records do not.
      const label = asset.status || asset.category || 'discovered';
      console.log(`${label.padEnd(14)} ${asset.url}${asset.path ? ` -> ${asset.path}` : ''}${asset.error ? ` (${asset.error.message})` : ''}`);
    }
    console.log(`\n${result.data.stats?.discovered ?? result.data.assets.length} discovered; ${result.data.stats?.results ?? result.data.assets.length} processed. Manifest: ${result.data.manifestPath || 'not written'}`);
  } else if (result.data?.outputPath) {
    console.log(`Wrote ${result.data.outputPath} (${result.data.bytes} bytes)`);
  } else {
    console.log(JSON.stringify(result.data || result, null, 2));
  }
  if (result.data?.limitations?.length) {
    console.error(`\n${result.data.limitations.length} limitation(s); inspect the JSON/manifest for details.`);
  }
}

async function doctor(json = false) {
  const converters = ['assimp', 'blender', 'fbx2gltf'].map((command) => {
    const result = spawnSync(command, ['--version'], { stdio: 'ignore', timeout: 3000 });
    return { command, available: !result.error && result.status === 0 };
  });
  const result = {
    schema: 'grabberanything/doctor/v1',
    node: process.version,
    fetch: typeof fetch === 'function',
    webSocket: typeof WebSocket === 'function',
    platform: `${process.platform} ${process.arch}`,
    converters,
    formats: formatCatalog(),
  };
  print(result, json);
}

export async function main(argv = process.argv.slice(2)) {
  let parsed;
  try { parsed = parseArgs(argv); }
  catch (error) { console.error(error.message); console.error(HELP); process.exitCode = 2; return; }
  const { command, options, positional } = parsed;
  const json = options.json === true;
  delete options.json;
  if (command === 'help' || command === '--help') { console.log(HELP); return; }
  try {
    if (command === 'mcp') {
      const { startMcpServer } = await import('./mcp/server.js');
      await startMcpServer();
      return;
    }
    if (command === 'formats') { print(formatCatalog(), json); return; }
    if (command === 'doctor') { await doctor(json); return; }
    const target = positional[0];
    if (!target && !['grab', 'discover', 'grab-url', 'inspect', 'convert'].includes(command)) throw new Error(`Unknown command ${command}`);
    if (!target && command !== 'grab') throw new Error(`${command} requires a URL or file path`);
    const normalized = normalizeOptions(options);
    let result;
    if (command === 'grab') result = await grab(target, normalized);
    else if (command === 'discover') result = await discover(target, normalized);
    else if (command === 'grab-url') result = await grabUrl(target, normalized);
    else if (command === 'inspect') result = await inspectTarget(target, normalized);
    else if (command === 'convert') result = await convertTarget(target, positional[1] || options.outDir, normalized);
    else throw new Error(`Unknown command ${command}`);
    print(result, json);
    if (result.ok === false) process.exitCode = 1;
  } catch (error) {
    console.error(`Error: ${error.message}`);
    if (options.verbose) console.error(error.stack);
    process.exitCode = 1;
  }
}

const entryPoint = process.argv[1] ? pathToFileURL(realpathSync(process.argv[1])).href : '';
if (import.meta.url === entryPoint) await main();
