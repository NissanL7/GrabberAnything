import readline from 'node:readline';
import { spawnSync } from 'node:child_process';
import { grab, discover, grabUrl } from '../core/crawler.js';
import { convertTarget, formatCatalog, inspectTarget } from '../core/target.js';
import { compactJson, evidence, failure } from '../core/evidence.js';

const VERSION = '0.2.1';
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
    description: 'Check Node.js capabilities and whether Assimp, Blender, or fbx2gltf is available on PATH.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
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
  if (name === 'list_formats') return evidence('list_formats', 'formats', formatCatalog());
  if (name === 'doctor') {
    const converters = ['assimp', 'blender', 'fbx2gltf'].map((command) => {
      const result = spawnSync(command, ['--version'], { stdio: 'ignore', timeout: 3000 });
      return { command, available: !result.error && result.status === 0 };
    });
    return evidence('doctor', 'runtime', {
      node: process.version,
      fetch: typeof fetch === 'function',
      webSocket: typeof WebSocket === 'function',
      platform: `${process.platform} ${process.arch}`,
      converters,
      formats: formatCatalog(),
    });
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
  const instructions = 'Use grab_assets to archive authorized websites, discover_assets to plan, and inspect_model/convert_model for local or remote 3D files. Read limitations before treating a result as complete.';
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
