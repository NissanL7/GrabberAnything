#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { grab, discover, grabUrl } from './core/crawler.js';
import { convertTarget, formatCatalog, inspectTarget } from './core/target.js';
import { normalizeOptions } from './core/options.js';
import { evidence } from './core/evidence.js';
import {
  DEFAULT_PROVIDER_BASE_URL, appendTempCredentials, fetchProviderDomains,
  generateTempCredentials, grabTempInbox,
} from './email/temp-mail.js';
import { auditGrab } from './analysis/report.js';
import { analyzeJavaScriptTarget } from './analysis/javascript.js';
import { runInstallationChecks } from './core/healthcheck.js';

const HELP = `# GrabberAnything — grab web assets and normalize 3D models to GLB

Usage:
  ga grab <url> [options]       Discover and download assets from a website
  ga discover <url> [options]   List discovered assets without downloading
  ga grab-url <url> [options]   Download one asset URL (models become GLB)
  ga inspect <url-or-file>      Inspect GLB/glTF/OBJ/STL/PLY metadata
  ga convert <url-or-file> [-o out.glb]
  ga temp-mail generate [--domain <csv>] [--provider <api-url>] [--save <file>]
  ga temp-mail inbox [--address <a> --password <p>] [--create] [--watch-seconds <n>]
  ga analyze-js <url-or-file>   Statically analyze JavaScript (never executed)
  ga report <grab-dir>          Audit a previous grab: hashes, missing files, coverage
  ga formats                    List native and external format support
  ga doctor                     Check runtime and optional converters
  ga check [--no-mcp-probe]     Verify the install and probe the MCP server
                                (see whether AI clients can connect)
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
      --har <file.har>          Ingest request URLs from a HAR 1.2 capture exported from your own browser
      --wait <ms>               CDP capture wait time (default: 5000)
      --header <name: value>   Extra request header (repeatable; e.g. "Cookie: ..." for your own session)
      --provider <api-url>      Temp-mail provider API base (default: https://api.mail.tm)
      --domain <csv>            Domains for ga temp-mail generate / --create
      --address <addr>          Temp mailbox address (ga temp-mail inbox)
      --password <pwd>          Temp mailbox password (or env GRABBER_TEMP_PASSWORD)
      --hide-password           Do not print the generated password (temp-mail generate)
      --save <file>             Append generated credentials (temp-mail inbox --create default: saved_emails.txt)
      --create                  Create the temp mailbox at the provider if missing
      --watch-seconds <n>       Wait up to n seconds for mail before grabbing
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
  '--cdp-url': 'cdpUrl', '--har': 'harPath', '--wait': 'waitMs', '--converter': 'converter', '--user-agent': 'userAgent', '--header': '__headers',
  '--domain': 'domain', '--provider': 'provider', '--address': 'address', '--password': 'password',
  '--save': 'save', '--watch-seconds': 'watchSeconds', '--username-length': 'usernameLength',
  '--password-length': 'passwordLength', '--max-messages': 'maxMessages',
}));
const BOOL_FLAGS = new Map(Object.entries({
  '--crawl-pages': 'crawlPages', '--same-domain': 'sameDomain', '--sitemap': 'sitemap',
  '--dry-run': 'dryRun', '--verbose': 'verbose', '-v': 'verbose', '--json': 'json',
  '--no-deep-css': 'deepCss', '--no-deep-js': 'deepJs', '--no-manifests': 'followManifests',
  '--no-resume': 'resume', '--no-keep-source': 'keepSource', '--no-robots': 'respectRobots',
  '--create': 'create', '--no-verify-hashes': 'verifyHashes', '--no-mcp-probe': 'probeMcp', '--hide-password': 'hidePassword',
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

async function runTempMail(subcommand, options, json) {
  const provider = options.provider || DEFAULT_PROVIDER_BASE_URL;
  if (subcommand === 'generate') {
    let domains = options.domain ? String(options.domain).split(',') : undefined;
    if (!domains && options.provider) domains = await fetchProviderDomains(provider);
    const credentials = generateTempCredentials({ domains, usernameLength: options.usernameLength, passwordLength: options.passwordLength });
    const savePath = await appendTempCredentials(options.save || 'saved_emails.txt', credentials);
    const hidePassword = options.hidePassword === true;
    const result = evidence('temp-mail-generate', 'temp-mail', {
      address: credentials.address,
      password: hidePassword ? undefined : credentials.password,
      domain: credentials.domain,
      savedTo: savePath,
      note: hidePassword
        ? 'Password hidden by --hide-password; it exists only in the saved credentials file. Locally generated addresses cannot receive mail unless the domain/provider actually serves them; use "ga temp-mail inbox --create" for a real receiving mailbox.'
        : 'Locally generated addresses cannot receive mail unless the domain/provider actually serves them; use "ga temp-mail inbox --create" for a real receiving mailbox.',
    });
    if (json) console.log(JSON.stringify(result, null, 2));
    else {
      console.log(`Email:    ${credentials.address}`);
      console.log(`Password: ${hidePassword ? '******** (hidden — see saved file)' : credentials.password}`);
      console.log(`Saved to: ${savePath} (plaintext — keep private)`);
      console.error('Note: this address was generated locally — it cannot receive mail unless the domain MX routes to a mailbox you control. For a real receiving mailbox use its provider API: ga temp-mail inbox --create --provider <api-url>');
    }
    return;
  }
  if (subcommand === 'inbox') {
    let address = options.address;
    let password = options.password || process.env.GRABBER_TEMP_PASSWORD;
    let generated = false;
    if (!address || !password) {
      if (!options.create) throw new Error('temp-mail inbox requires --address and --password (or env GRABBER_TEMP_PASSWORD), or --create to generate a new mailbox');
      if (address && !password) throw new Error('temp-mail inbox with --address also requires --password (or env GRABBER_TEMP_PASSWORD)');
      let domains = options.domain ? String(options.domain).split(',') : undefined;
      if (!domains) domains = await fetchProviderDomains(provider);
      const credentials = generateTempCredentials({ domains, usernameLength: options.usernameLength, passwordLength: options.passwordLength });
      address = credentials.address;
      password = credentials.password;
      generated = true;
      const savePath = await appendTempCredentials(options.save || 'saved_emails.txt', credentials);
      console.error(`Mailbox ${address} (credentials saved to ${savePath}; plaintext — keep private). Use --watch-seconds to wait for new mail.`);
    }
    const watchSeconds = Math.max(0, Number(options.watchSeconds) || 0);
    if (watchSeconds > 0) {
      console.error(`Waiting up to ${watchSeconds}s for mail at ${address} ...`);
    }
    const grabbed = await grabTempInbox({
      baseUrl: provider, address, password,
      outDir: options.outDir || './grabbed/temp-inbox',
      createIfMissing: !!options.create, dryRun: !!options.dryRun,
      maxMessages: options.maxMessages ? Number(options.maxMessages) : 50,
      watchSeconds,
    });
    const result = evidence('temp-mail-inbox', address, {
      provider, address, generated,
      outDir: grabbed.outDir, manifestPath: grabbed.manifestPath,
      messages: grabbed.messages, stats: grabbed.stats, unknowns: grabbed.unknowns,
    }, { limitations: grabbed.limitations, stats: grabbed.stats });
    if (!grabbed.ok) {
      result.ok = false;
      result.error = { code: 'temp_inbox_failed', message: `${grabbed.limitations.length} limitation(s) while grabbing ${address}; see manifest` };
    }
    if (json) console.log(JSON.stringify(result, null, 2));
    else {
      for (const message of grabbed.messages) console.log(`downloaded     ${message.id} ${message.subject || '(no subject)'} -> ${message.path}`);
      if (!grabbed.messages.length) console.log(`No messages found yet for ${address}${watchSeconds ? ` within ${watchSeconds}s` : ''}. The mailbox still exists at the provider while unexpired.`);
      console.log(`\n${grabbed.stats.messages} message(s), ${grabbed.stats.attachments} attachment(s). Manifest: ${grabbed.manifestPath || 'not written (dry-run)'}`);
      if (!grabbed.ok) console.error(result.error.message);
    }
    if (!grabbed.ok) process.exitCode = 1;
    return;
  }
  if (!subcommand || subcommand === 'help' || subcommand === '--help') { console.log(HELP); return; }
  throw new Error(`Unknown temp-mail subcommand ${subcommand} (use "generate" or "inbox")`);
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
    if (command === 'check') {
      const health = await runInstallationChecks({ probeMcp: options.probeMcp !== false });
      if (json) {
        console.log(JSON.stringify(health, null, 2));
      } else {
        console.log(`GrabberAnything v${health.version} install check (${health.node}, ${health.platform})`);
        for (const item of health.checks) {
          const mark = item.status === 'pass' ? 'PASS' : item.status === 'warn' ? 'WARN' : 'FAIL';
          console.log(`[${mark}] ${item.label} — ${item.detail}`);
        }
        console.log(`\n${health.summary.pass} passed, ${health.summary.warn} warning(s), ${health.summary.fail} failed.`);
      }
      if (!health.ok) process.exitCode = 1;
      return;
    }
    if (command === 'temp-mail') {
      await runTempMail(positional[0], normalizeOptions(options), json);
      return;
    }
    const normalized = normalizeOptions(options);
    if (command === 'analyze-js') {
      const target = positional[0];
      if (!target) throw new Error('analyze-js requires a URL or file path');
      print(evidence('analyze_javascript', target, await analyzeJavaScriptTarget(target, normalized)), json);
      return;
    }
    if (command === 'report') {
      const target = positional[0];
      if (!target) throw new Error('report requires a grab output directory or manifest.json path');
      const report = await auditGrab(target, { verifyHashes: options.verifyHashes !== false });
      print(evidence('audit_grab', report.manifestPath, report, { limitations: report.limitations }), json);
      if (!report.ok) process.exitCode = 1;
      return;
    }
    const target = positional[0];
    if (!target && !['grab', 'discover', 'grab-url', 'inspect', 'convert'].includes(command)) throw new Error(`Unknown command ${command}`);
    if (!target && command !== 'grab') throw new Error(`${command} requires a URL or file path`);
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
