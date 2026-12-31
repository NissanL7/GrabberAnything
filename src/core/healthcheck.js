/**
 * Installation / plugin health check: answers "is GrabberAnything installed
 * correctly, and can an AI client actually talk to it?" without guessing.
 * Checks the Node runtime gates (engines >=22, fetch, WebSocket for CDP),
 * entry files, dependency resolution, package/version consistency, optional
 * converters, and — by default — probes the MCP stdio server exactly like a
 * real AI client would (initialize + tools/list over a subprocess).
 *
 * Every check reports pass/fail/warn with an actionable detail line. A
 * failed `mcp-stdio-probe` means AI clients will not see the plugin, no
 * matter how healthy the rest looks.
 */
import { spawn, spawnSync } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { VERSION } from './options.js';

export const EXPECTED_MCP_TOOLS = Object.freeze([
  'grab_assets', 'discover_assets', 'grab_url', 'inspect_model', 'convert_model',
  'list_formats', 'doctor', 'generate_temp_address', 'check_temp_inbox',
  'audit_grab', 'analyze_javascript',
]);

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLI_PATH = path.join(ROOT, 'src', 'cli.js');

function check(checks, id, label, status, detail) {
  checks.push({ id, label, status, detail });
}

async function probeMcpStdio(timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      try { child.kill('SIGTERM'); } catch { /* already gone */ }
      resolve(result);
    };
    const child = spawn(process.execPath, [CLI_PATH, 'mcp'], { cwd: ROOT, stdio: ['pipe', 'pipe', 'pipe'] });
    const timer = setTimeout(() => finish({ ok: false, detail: `MCP server did not answer within ${timeoutMs}ms` }), timeoutMs);
    const done = (result) => { clearTimeout(timer); finish(result); };
    child.on('error', (error) => done({ ok: false, detail: `Could not spawn MCP server: ${error.message}` }));
    const rl = readline.createInterface({ input: child.stdout });
    rl.on('line', (line) => {
      let message;
      try { message = JSON.parse(line); } catch { return; }
      if (message.id === 2 && Array.isArray(message.result?.tools)) {
        const names = message.result.tools.map((tool) => tool.name).filter(Boolean);
        const missing = EXPECTED_MCP_TOOLS.filter((name) => !names.includes(name));
        if (missing.length) {
          done({ ok: false, detail: `MCP tools/list answered but is missing ${missing.join(', ')} (got ${names.length}: ${names.join(', ')})` });
        } else {
          done({ ok: true, detail: `MCP stdio probe OK: initialize + tools/list returned ${names.length} tools (${names.join(', ')})` });
        }
      }
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'grabberanything-healthcheck', version: VERSION } } })}\n`);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`);
  });
}

/**
 * Run all installation checks. `probeMcp: false` skips the subprocess probe
 * (e.g. when already running inside the MCP server, where stdio working is
 * proven by the call itself).
 */
export async function runInstallationChecks({ probeMcp = true, mcpTimeoutMs = 15000 } = {}) {
  const checks = [];

  const major = Number.parseInt((process.versions.node || '0').split('.')[0], 10);
  check(
    checks, 'node-version', 'Node.js >= 22 (package engines)',
    major >= 22 ? 'pass' : 'fail',
    major >= 22
      ? `Node ${process.version}`
      : `Node ${process.version} is too old — CDP/WebSocket features need >= 22; install Node 22+ and retry`,
  );
  check(
    checks, 'node-fetch', 'global fetch available',
    typeof fetch === 'function' ? 'pass' : 'fail',
    typeof fetch === 'function' ? 'fetch() present' : 'fetch() missing — this Node build cannot make HTTP requests',
  );
  check(
    checks, 'node-websocket', 'global WebSocket (needed for CDP capture)',
    typeof WebSocket === 'function' ? 'pass' : 'fail',
    typeof WebSocket === 'function' ? 'WebSocket present (CDP capture available)' : 'WebSocket missing — CDP capture unavailable until Node >= 22 with WebSocket enabled',
  );

  const entryFiles = ['package.json', path.join('src', 'cli.js'), path.join('src', 'index.js'), path.join('src', 'mcp', 'server.js')];
  const missingFiles = [];
  for (const relative of entryFiles) {
    const info = await stat(path.join(ROOT, relative)).catch(() => null);
    if (!info?.isFile()) missingFiles.push(relative);
  }
  check(
    checks, 'entry-files', 'package entry files present (cli/index/mcp)',
    missingFiles.length ? 'fail' : 'pass',
    missingFiles.length
      ? `Missing: ${missingFiles.join(', ')} — the checkout is incomplete; re-clone or reinstall`
      : `All present under ${ROOT}`,
  );

  try {
    await import('cheerio');
    check(checks, 'dependency-cheerio', 'runtime dependency "cheerio" resolvable', 'pass', 'cheerio import OK');
  } catch (error) {
    check(checks, 'dependency-cheerio', 'runtime dependency "cheerio" resolvable', 'fail', `cheerio import failed (${error.message}) — run: npm install`);
  }

  let packageVersion = null;
  try {
    packageVersion = JSON.parse(await readFile(path.join(ROOT, 'package.json'), 'utf8')).version || null;
  } catch { /* reported by entry-files check */ }
  check(
    checks, 'version-consistency', 'package.json version matches runtime VERSION',
    packageVersion === VERSION ? 'pass' : 'fail',
    packageVersion === VERSION
      ? `v${VERSION} consistent (package.json = runtime)`
      : `package.json says ${packageVersion ?? 'unknown'} but runtime VERSION is ${VERSION} — reinstall/update the package`,
  );

  const converters = ['assimp', 'blender', 'fbx2gltf'].map((command) => {
    const result = spawnSync(command, ['--version'], { stdio: 'ignore', timeout: 3000 });
    return { command, available: !result.error && result.status === 0 };
  });
  const foundConverters = converters.filter((c) => c.available).map((c) => c.command);
  check(
    checks, 'optional-converters', 'external model converters (optional)',
    foundConverters.length ? 'pass' : 'warn',
    foundConverters.length
      ? `Available: ${foundConverters.join(', ')}`
      : 'None on PATH (assimp/blender/fbx2gltf) — FBX/DAE/USD/BLEND stay source-only; GLB/glTF/OBJ/STL/PLY still work natively',
  );

  if (probeMcp) {
    const probe = await probeMcpStdio(mcpTimeoutMs);
    check(
      checks, 'mcp-stdio-probe', 'MCP server answers like a real AI client (initialize + tools/list)',
      probe.ok ? 'pass' : 'fail', probe.detail,
    );
  } else {
    check(checks, 'mcp-stdio-probe', 'MCP server answers like a real AI client (initialize + tools/list)', 'pass', 'Skipped subprocess probe (already running inside the MCP server)');
  }

  const summary = { total: checks.length, pass: 0, fail: 0, warn: 0 };
  for (const item of checks) summary[item.status] += 1;
  return {
    ok: summary.fail === 0,
    schema: 'grabberanything/healthcheck/v1',
    version: VERSION,
    generatedAt: new Date().toISOString(),
    node: process.version,
    platform: `${process.platform} ${process.arch}`,
    checks,
    summary,
  };
}
