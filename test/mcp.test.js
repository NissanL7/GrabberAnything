import test from 'node:test';
import assert from 'node:assert/strict';
import { handleMcpMessage, TOOL_DEFINITIONS } from '../src/mcp/server.js';

async function exchange(messages) {
  const lines = [];
  for (const message of messages) await handleMcpMessage(JSON.stringify(message), (line) => lines.push(JSON.parse(line)));
  return lines;
}

test('MCP initialize and tools/list use JSON-RPC contracts', async () => {
  const lines = await exchange([
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
  ]);
  assert.equal(lines[0].result.serverInfo.name, 'grabberanything');
  assert.ok(lines[1].result.tools.some((tool) => tool.name === 'grab_assets'));
  assert.equal(TOOL_DEFINITIONS.length, 11);
});

test('MCP list_formats returns structured evidence', async () => {
  const [line] = await exchange([{ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_formats', arguments: {} } }]);
  assert.equal(line.result.isError, false);
  assert.equal(line.result.structuredContent.data.nativeGlb[0], 'glb');
});

test('MCP unknown tools return an error result rather than crashing', async () => {
  const [line] = await exchange([{ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'not_a_tool', arguments: {} } }]);
  assert.equal(line.result.isError, true);
});

test('MCP 2026 metadata requests support discovery and resultType', async () => {
  const meta = { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} } };
  const lines = await exchange([
    { jsonrpc: '2.0', id: 5, method: 'server/discover', params: meta },
    { jsonrpc: '2.0', id: 6, method: 'tools/list', params: meta },
    { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { ...meta, name: 'list_formats', arguments: {} } },
  ]);
  assert.equal(lines[0].result.resultType, 'complete');
  assert.ok(lines[0].result.supportedVersions.includes('2026-07-28'));
  assert.equal(lines[1].result.resultType, 'complete');
  assert.equal(lines[2].result.resultType, 'complete');
});

test('MCP rejects an unknown modern protocol version explicitly', async () => {
  const [line] = await exchange([{ jsonrpc: '2.0', id: 8, method: 'tools/list', params: { _meta: { 'io.modelcontextprotocol/protocolVersion': '1900-01-01' } } }]);
  assert.equal(line.error.code, -32022);
  assert.ok(line.error.data.supported.includes('2026-07-28'));
});
