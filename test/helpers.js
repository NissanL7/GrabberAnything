import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export async function withServer(routes, run) {
  const server = http.createServer((req, res) => {
    const route = routes[req.url];
    if (!route) { res.writeHead(404); res.end('not found'); return; }
    if (route.redirect) {
      res.writeHead(route.status || 302, { location: typeof route.redirect === 'function' ? route.redirect(base) : route.redirect });
      res.end();
      return;
    }
    res.writeHead(route.status || 200, { 'content-type': route.type || 'text/plain', ...(route.headers || {}) });
    res.end(typeof route.body === 'function' ? route.body(base) : route.body);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try { return await run(base, server); }
  finally { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); }
}

export async function withTempDir(run, prefix = 'grabberanything-test-') {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  try { return await run(dir); }
  finally { await rm(dir, { recursive: true, force: true }); }
}

export function route(type, body, extra = {}) { return { type, body, ...extra }; }
