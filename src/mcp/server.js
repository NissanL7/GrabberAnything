import readline from 'node:readline';
import { spawnSync } from 'node:child_process';
import { grab, discover, grabUrl } from '../core/crawler.js';
import { convertTarget, formatCatalog, inspectTarget } from '../core/target.js';
import { compactJson, evidence, failure } from '../core/evidence.js';
import {
  DEFAULT_PROVIDER_BASE_URL, appendTempCredentials, generateTempCredentials,
  grabTempInbox,
} from '../email/temp-mail.js';
import { auditGrab } from '../analysis/report.js';
import { analyzeJavaScriptTarget } from '../analysis/javascript.js';
import { runInstallationChecks } from '../core/healthcheck.js';

const VERSION = '0.5.2';
const PROTOCOL_VERSION = '2024-11-05';
const MODERN_PROTOCOL_VERSION = '2026-07-28';
const VERSION_META = 'io.modelcontextprotocol/protocolVersion';
const LEGACY_VERSIONS = ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'];
const SUPPORTED_VERSIONS = [MODERN_PROTOCOL_VERSION, ...LEGACY_VERSIONS];

const optionProperties = {
  outDir: { type: 'string', description: 'Output directory; default ./grabbed' },
  types: { type: 'array', items: { type: 'string' }, description: 'Asset categories to download (model, texture, image, audio, video, font, style, script, data, document, archive, email; mail/message alias email); discovery still follows text references' },
  concurrency: { type: 'integer', minimum: 1, maximum: 32 },
  timeout: { type: 'integer', minimum: 500 },
  retries: { type: 'integer', minimum: 0, maximum: 5 },
  crawlPages: { type: 'boolean' },
  maxPages: { type: 'integer', minimum: 1 },
  maxDepth: { type: 'integer', minimum: 0 },
  maxAssets: { type: 'integer', minimum: 1 },
  maxBytes: { type: 'integer', minimum: 1, description: 'Maximum bytes per downloaded file' },
  maxTextBytes: { type: 'integer', minimum: 1, description: 'Maximum bytes for parsed text documents' },
  sameDomain: { type: 'boolean' },
  deepCss: { type: 'boolean' },
  deepJs: { type: 'boolean' },
  followManifests: { type: 'boolean' },
  sitemap: { type: 'boolean' },
  dryRun: { type: 'boolean' },
  resume: { type: 'boolean' },
  keepSource: { type: 'boolean' },
  respectRobots: { type: 'boolean' },
  cdpUrl: { type: 'string', description: 'Optional Chrome DevTools Protocol websocket URL' },
  harPath: { type: 'string', description: 'Optional HAR 1.2 capture file exported from your own browser; its request URLs are ingested like CDP traffic' },
  waitMs: { type: 'integer', minimum: 0, maximum: 60000 },
  include: { type: 'array', items: { type: 'string' }, description: 'URL regular expressions to include for discovered assets; the seed page remains eligible' },
  exclude: { type: 'array', items: { type: 'string' }, description: 'URL regular expressions to exclude' },
  converter: { type: 'string', enum: ['auto', 'assimp', 'none'] },
  headers: { type: 'object', additionalProperties: { type: 'string' }, description: 'Extra request headers, e.g. a Cookie header for a temp-inbox session the user already owns in their browser; values are never echoed in results' },
};

const targetOptionsSchema = {
  type: 'object',
  properties: optionProperties,
  additionalProperties: true,
};

function targetSchema(urlName = 'url') {
  return {
    type: 'object',
    properties: {
      [urlName]: { type: 'string', description: 'HTTP(S) URL, file:// URL, or local file path' },
      options: targetOptionsSchema,
    },
    required: [urlName],
    additionalProperties: true,
  };
}

export const TOOL_DEFINITIONS = Object.freeze([
  {
    name: 'grab_assets',
    title: 'Grab website assets and convert 3D models to GLB',
    description: 'Discover assets recursively in HTML, CSS, JavaScript, glTF manifests, sitemaps, and optionally CDP network traffic. Downloads selected assets and writes a manifest. Only use on sites you are authorized to archive.',
    inputSchema: targetSchema('url'),
  },
  {
    name: 'discover_assets',
    title: 'Discover website assets without downloading',
    description: 'Return discovered asset URLs, categories, sources, pages, and coverage limitations. Useful for planning a grab before downloading.',
    inputSchema: targetSchema('url'),
  },
  {
    name: 'grab_url',
    title: 'Grab one asset URL',
    description: 'Download a single HTTP(S) asset. Supported model formats are converted to GLB when possible; the original is retained if conversion is unavailable.',
    inputSchema: targetSchema('url'),
  },
  {
    name: 'inspect_model',
    title: 'Inspect a 3D model or asset',
    description: 'Inspect a local file or remote URL. Reports GLB chunks and scene facts, glTF dependency counts, OBJ/STL/PLY facts, and explicit inspection errors.',
    inputSchema: targetSchema('target'),
  },
  {
    name: 'convert_model',
    title: 'Convert a model to GLB',
    description: 'Convert a local file or URL to a self-contained GLB. glTF/OBJ/STL/PLY use native converters; other formats may require Assimp or Blender on PATH.',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string' },
        output: { type: 'string', description: 'Destination .glb path; defaults beside the input' },
        options: targetOptionsSchema,
      },
      required: ['target'],
      additionalProperties: true,
    },
  },
  {
    name: 'list_formats',
    title: 'List supported asset and model formats',
    description: 'List native GLB handling, native conversions, formats requiring external converters, and detection-only formats.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'doctor',
    title: 'Check GrabberAnything runtime and converters',
    description: 'Check Node.js capabilities and whether Assimp, Blender, or fbx2gltf is available on PATH. With deep:true, also run the full installation check (entry files, dependency resolution, version consistency) — use it to verify the plugin install is healthy before grabbing.',
    inputSchema: {
      type: 'object',
      properties: { deep: { type: 'boolean', description: 'Run full installation checks in addition to runtime checks' } },
      additionalProperties: true,
    },
  },
  {
    name: 'generate_temp_address',
    title: 'Generate a temporary email address and password locally',
    description: 'Generate a random temp address + password (saved_emails.txt-compatible format). Local generation alone cannot receive mail unless the domain/provider serves it; use check_temp_inbox with a provider for reception. For the user\'s own testing/privacy mailboxes only — never to bypass another service\'s sign-in, paywall, or bot controls.',
    inputSchema: {
      type: 'object',
      properties: {
        domains: { type: 'array', items: { type: 'string' }, description: 'Candidate domains; defaults to example.com, testmail.com, temp.org (generate-only domains)' },
        usernameLength: { type: 'integer', minimum: 1, maximum: 64 },
        passwordLength: { type: 'integer', minimum: 1, maximum: 128 },
        savePath: { type: 'string', description: 'Optional credentials file to append "address,password" to (plaintext)' },
        includePassword: { type: 'boolean', description: 'Set false to omit the password from the result (e.g. when the reply may be logged/shared); the password is still saved to savePath when given' },
      },
      additionalProperties: true,
    },
  },
  {
    name: 'check_temp_inbox',
    title: 'Grab messages from a temp-mail provider inbox',
    description: 'Use a provider\'s public API (mail.tm style; default https://api.mail.tm) to open a mailbox the user owns — creating it first only when options.create is true — optionally wait for mail, then save each message as .eml plus attachments with a manifest. Passwords/tokens are never returned. Use only for the user\'s own testing/privacy mailboxes, respecting provider terms; never to bypass another service\'s sign-in or bot controls.',
    inputSchema: {
      type: 'object',
      properties: {
        provider: { type: 'string', description: 'Provider API base URL; default https://api.mail.tm' },
        address: { type: 'string', description: 'Mailbox address at the provider' },
        password: { type: 'string', description: 'Mailbox password (never echoed in results)' },
        options: {
          type: 'object',
          properties: {
            ...optionProperties,
            create: { type: 'boolean', description: 'Create the mailbox at the provider if it does not exist yet' },
            watchSeconds: { type: 'integer', minimum: 0, description: 'Wait up to this many seconds for a first message before grabbing; an empty result after waiting is reported as a watch_window_empty limitation' },
            watchIntervalMs: { type: 'integer', minimum: 10, description: 'Polling interval while waiting (default 5000)' },
            maxMessages: { type: 'integer', minimum: 1 },
          },
          additionalProperties: true,
        },
      },
      required: ['address', 'password'],
      additionalProperties: true,
    },
  },
  {
    name: 'audit_grab',
    title: 'Audit a saved grab against its manifest',
    description: 'Verify a previous grab output directory (or its manifest.json) against what is on disk: SHA-256 integrity, missing files, path escapes, counts by status/category/format, discovered-but-not-selected assets, and explicit unknowns. Integrity contradictions are reported, never smoothed over.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Grab output directory or manifest.json path' },
        verifyHashes: { type: 'boolean', description: 'Verify SHA-256 hashes (default true)' },
      },
      required: ['path'],
      additionalProperties: true,
    },
  },
  {
    name: 'analyze_javascript',
    title: 'Statically analyze a JavaScript file or URL',
    description: 'Parse JavaScript as text WITHOUT executing it: report fetch/XHR/EventSource/WebSocket endpoints with inferred methods, client routes, import/require/dynamic-import specifiers, the sourceMappingURL pointer, and asset references, each with line numbers and confidence. Dynamically built URLs stay listed as unknowns.',
    inputSchema: targetSchema('target'),
  },
]);

function mergedOptions(args) {
  if (args.options !== undefined && (!args.options || typeof args.options !== 'object' || Array.isArray(args.options))) {
    const error = new Error('options must be an object');
    error.code = 'invalid_option';
    throw error;
  }
  const options = { ...(args.options || {}) };
  for (const key of Object.keys(optionProperties)) {
    if (args[key] !== undefined) options[key] = args[key];
  }
  return options;
}

async function executeTool(name, args) {
  if (name === 'grab_assets') return grab(args.url, mergedOptions(args));
  if (name === 'discover_assets') return discover(args.url, mergedOptions(args));
  if (name === 'grab_url') return grabUrl(args.url, mergedOptions(args));
  if (name === 'inspect_model') return inspectTarget(args.target, mergedOptions(args));
  if (name === 'convert_model') {
    if (!args.output || !String(args.output).toLowerCase().endsWith('.glb')) {
      if (args.output) throw new Error('output must end in .glb');
    }
    return convertTarget(args.target, args.output, mergedOptions(args));
  }
  if (name === 'generate_temp_address') {
    const credentials = generateTempCredentials({
      domains: args.domains,
      usernameLength: args.usernameLength,
      passwordLength: args.passwordLength,
    });
    let savedTo = null;
    if (args.savePath) savedTo = await appendTempCredentials(args.savePath, credentials);
    const includePassword = args.includePassword !== false;
    return evidence('generate_temp_address', 'temp-mail', {
      ...credentials,
      password: includePassword ? credentials.password : undefined,
      savedTo,
      note: includePassword
        ? 'Locally generated addresses cannot receive mail unless the domain/provider serves them; use check_temp_inbox with a provider base URL for reception.'
        : 'Password omitted by includePassword:false — retrieve it from the saved credentials file. Locally generated addresses cannot receive mail unless the domain/provider serves them; use check_temp_inbox with a provider base URL for reception.',
    });
  }
  if (name === 'check_temp_inbox') {
    const options = mergedOptions(args);
    const provider = args.provider || DEFAULT_PROVIDER_BASE_URL;
    const watchSeconds = Math.max(0, Number(options.watchSeconds) || 0);
    const grabbed = await grabTempInbox({
      baseUrl: provider, address: args.address, password: args.password,
      outDir: options.outDir, createIfMissing: !!options.create, dryRun: !!options.dryRun,
      maxMessages: options.maxMessages ? Number(options.maxMessages) : 50,
      watchSeconds,
      watchIntervalMs: options.watchIntervalMs ? Number(options.watchIntervalMs) : undefined,
    });
    const result = evidence('check_temp_inbox', args.address, {
      provider, address: args.address,
      outDir: grabbed.outDir, manifestPath: grabbed.manifestPath,
      messages: grabbed.messages, stats: grabbed.stats, unknowns: grabbed.unknowns,
    }, { limitations: grabbed.limitations, stats: grabbed.stats });
    if (!grabbed.ok) {
      result.ok = false;
      result.error = { code: 'temp_inbox_failed', message: `${grabbed.limitations.length} limitation(s) while grabbing inbox; see manifest` };
    }
    return result;
  }
  if (name === 'audit_grab') {
    const report = await auditGrab(args.path, { verifyHashes: args.verifyHashes !== false });
    const result = evidence('audit_grab', report.manifestPath, report, { limitations: report.limitations });
    if (!report.ok) { result.ok = false; result.error = { code: 'audit_failed', message: 'Grab audit found integrity contradictions or a failed grab; see data.integrity and data.limitations' }; }
    return result;
  }
  if (name === 'analyze_javascript') {
    return evidence('analyze_javascript', args.target, await analyzeJavaScriptTarget(args.target, mergedOptions(args)));
  }
  if (name === 'list_formats') return evidence('list_formats', 'formats', formatCatalog());
  if (name === 'doctor') {
    const converters = ['assimp', 'blender', 'fbx2gltf'].map((command) => {
      const result = spawnSync(command, ['--version'], { stdio: 'ignore', timeout: 3000 });
      return { command, available: !result.error && result.status === 0 };
    });
    const data = {
      node: process.version,
      fetch: typeof fetch === 'function',
      webSocket: typeof WebSocket === 'function',
      platform: `${process.platform} ${process.arch}`,
      converters,
      formats: formatCatalog(),
    };
    if (args.deep === true) {
      // No subprocess probe needed: this call arriving proves stdio works.
      data.installation = await runInstallationChecks({ probeMcp: false });
    }
    return evidence('doctor', 'runtime', data);
  }
  throw new Error(`Unknown tool: ${name}`);
}

function response(id, result) {
  return JSON.stringify({ jsonrpc: '2.0', id, result });
}

function rpcError(id, code, message, data) {
  return JSON.stringify({ jsonrpc: '2.0', id: id ?? null, error: { code, message, ...(data ? { data } : {}) } });
}

export async function handleMcpMessage(message, write = (line) => process.stdout.write(`${line}\n`)) {
  let parsed;
  try { parsed = typeof message === 'string' ? JSON.parse(message) : message; }
  catch { write(rpcError(null, -32700, 'Parse error')); return; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.jsonrpc !== '2.0') {
    write(rpcError(null, -32600, 'Invalid Request'));
    return;
  }
  const { id, method, params } = parsed;
  const validId = id === null || typeof id === 'string' || (typeof id === 'number' && Number.isFinite(id));
  if (typeof method !== 'string' || !method) {
    write(rpcError(validId ? id : null, -32600, 'Invalid Request'));
    return;
  }
  // Notifications have no id and must not receive a JSON-RPC response.
  if (method.startsWith('notifications/')) return;
  if (!validId) {
    write(rpcError(null, -32600, 'Invalid Request'));
    return;
  }
  if (params !== undefined && (!params || typeof params !== 'object' || Array.isArray(params))) {
    write(rpcError(id, -32602, 'Invalid params', { reason: 'params must be an object' }));
    return;
  }
  const meta = params?._meta;
  if (meta != null && (typeof meta !== 'object' || Array.isArray(meta))) {
    write(rpcError(id, -32602, 'Invalid params', { reason: '_meta must be an object' }));
    return;
  }
  const requestedModernVersion = meta?.[VERSION_META];
  if (requestedModernVersion != null && typeof requestedModernVersion !== 'string') {
    write(rpcError(id, -32602, 'Invalid params', { reason: 'protocolVersion metadata must be a string' }));
    return;
  }
  const isModern = requestedModernVersion !== undefined;
  if (isModern && !SUPPORTED_VERSIONS.includes(requestedModernVersion)) {
    write(rpcError(id, -32022, 'Unsupported protocol version', { supported: SUPPORTED_VERSIONS, requested: requestedModernVersion }));
    return;
  }
  const writeResult = (result) => {
    const output = isModern && result && typeof result === 'object' && !Array.isArray(result)
      ? { resultType: 'complete', ...result }
      : result;
    write(response(id, output));
  };
  const instructions = 'Use grab_assets to archive authorized websites, discover_assets to plan, inspect_model/convert_model for local or remote 3D files, and generate_temp_address/check_temp_inbox only for temp mailboxes the user owns via a provider public API. Read limitations before treating a result as complete.';
  try {
    if (method === 'server/discover' && isModern) {
      writeResult({
        supportedVersions: SUPPORTED_VERSIONS,
        capabilities: { tools: { listChanged: false } },
        _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'grabberanything', version: VERSION } },
        instructions,
        ttlMs: 0,
        cacheScope: 'public',
      });
    } else if (method === 'initialize' && !isModern) {
      const requestedVersion = params?.protocolVersion || PROTOCOL_VERSION;
      if (!LEGACY_VERSIONS.includes(requestedVersion)) {
        write(rpcError(id, -32022, 'Unsupported protocol version', { supported: LEGACY_VERSIONS, requested: requestedVersion }));
        return;
      }
      writeResult({
        protocolVersion: requestedVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'grabberanything', version: VERSION },
        instructions,
      });
    } else if (method === 'ping') writeResult({});
    else if (method === 'tools/list') {
      writeResult({
        tools: TOOL_DEFINITIONS,
        ...(isModern ? { ttlMs: 0, cacheScope: 'public' } : {}),
      });
    } else if (method === 'tools/call') {
      const name = params?.name;
      const args = params?.arguments === undefined ? {} : params.arguments;
      if (typeof name !== 'string' || !args || typeof args !== 'object' || Array.isArray(args)) {
        write(rpcError(id, -32602, 'Invalid params', { reason: 'tools/call requires a tool name and object arguments' }));
        return;
      }
      if (!TOOL_DEFINITIONS.some((tool) => tool.name === name)) {
        writeResult({ content: [{ type: 'text', text: `Unknown tool: ${name}` }], isError: true });
        return;
      }
      try {
        const result = await executeTool(name, args);
        writeResult({
          content: [{ type: 'text', text: compactJson(result) }],
          structuredContent: result,
          isError: result.ok === false,
        });
      } catch (error) {
        const result = failure(name, args.url || args.target || null, error.code || 'tool_failed', error.message);
        writeResult({ content: [{ type: 'text', text: compactJson(result) }], structuredContent: result, isError: true });
      }
    } else if (method === 'shutdown') writeResult(isModern ? {} : null);
    else write(rpcError(id, -32601, `Method not found: ${method}`));
  } catch (error) {
    write(rpcError(id, -32603, 'Internal error', { message: error.message }));
  }
}

export async function startMcpServer({ input = process.stdin, output = process.stdout } = {}) {
  const write = (line) => output.write(`${line}\n`);
  const lines = readline.createInterface({ input, crlfDelay: Infinity });
  lines.on('line', (line) => {
    if (!line.trim()) return;
    void handleMcpMessage(line, write);
  });
  await new Promise((resolve) => lines.on('close', resolve));
}
