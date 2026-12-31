/**
 * Optional Chrome DevTools Protocol capture for assets created by JavaScript or
 * WebGL loaders. It only attaches to a user-supplied websocket endpoint.
 */
export async function captureWithCdp(targetUrl, cdpUrl, waitMs = 5000) {
  if (!cdpUrl) return { urls: [], cookies: null, limitations: [{ code: 'cdp_not_configured', message: 'No CDP websocket URL supplied' }] };
  if (typeof WebSocket === 'undefined') {
    return { urls: [], cookies: null, limitations: [{ code: 'cdp_unsupported', message: 'This Node.js runtime has no WebSocket implementation' }] };
  }
  const limitations = [];
  const urls = new Set();
  let socket;
  try {
    socket = new WebSocket(cdpUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CDP websocket connection timed out')), 10000);
      socket.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      socket.addEventListener('error', () => { clearTimeout(timer); reject(new Error('Could not connect to CDP websocket')); }, { once: true });
    });
    let nextId = 1;
    const pending = new Map();
    let sessionId;
    socket.addEventListener('message', (event) => {
      let message;
      try { message = JSON.parse(String(event.data)); } catch { return; }
      if (message.id && pending.has(message.id)) {
        const { resolve, reject } = pending.get(message.id);
        pending.delete(message.id);
        if (message.error) reject(new Error(message.error.message || 'CDP error'));
        else resolve(message.result || {});
      }
      if (message.method === 'Network.requestWillBeSent' && message.params?.request?.url) {
        urls.add(message.params.request.url);
      }
    });
    const send = (method, params = {}, useSession = true) => new Promise((resolve, reject) => {
      const id = nextId++;
      const message = { id, method, params };
      if (useSession && sessionId) message.sessionId = sessionId;
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`CDP ${method} timed out`)); }, 10000);
      pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (error) => { clearTimeout(timer); reject(error); },
      });
      socket.send(JSON.stringify(message));
    });

    // Browser endpoints need a flattened page session; page endpoints do not.
    try {
      const targets = await send('Target.getTargets', {}, false);
      const target = targets.targetInfos?.find((item) => item.type === 'page' && (!targetUrl || item.url === targetUrl))
        || targets.targetInfos?.find((item) => item.type === 'page');
      if (target) {
        const attached = await send('Target.attachToTarget', { targetId: target.targetId, flatten: true }, false);
        sessionId = attached.sessionId;
      }
    } catch {
      // A page-level websocket rejects Target domain commands; that is expected.
    }
    await send('Network.enable');
    await send('Page.enable');
    await send('Runtime.enable');
    if (targetUrl) {
      try { await send('Page.navigate', { url: targetUrl }); }
      catch (error) { limitations.push({ code: 'cdp_navigate_failed', message: error.message }); }
    }
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, Math.min(waitMs, 60000))));
    try {
      const result = await send('Runtime.evaluate', {
        expression: `JSON.stringify({resources: performance.getEntriesByType('resource').map(e => e.name), dom: [...document.querySelectorAll('[src],[href],[data],[poster],[data-src],[data-url],[data-asset],[data-model],[data-download],[data-attachment]')].flatMap(e => ['src','href','data','poster','data-src','data-url','data-asset','data-model','data-download','data-attachment'].map(a => e.getAttribute(a)).filter(Boolean))})`,
        returnByValue: true,
      });
      const value = JSON.parse(result.result?.value || '{}');
      for (const url of [...(value.resources || []), ...(value.dom || [])]) {
        try { urls.add(new URL(url, targetUrl).href); } catch { /* ignore invalid resource names */ }
      }
    } catch (error) {
      limitations.push({ code: 'cdp_evaluate_failed', message: error.message });
    }
    // Session cookies: a JS-shell inbox (temp-mail style) rejects API and
    // .eml requests that arrive without the mailbox cookie your browser
    // holds. Read this origin's cookies from the user's own browser session
    // so captured URLs can actually be downloaded afterwards. Values are
    // used only as the Cookie request header for this run and are stripped
    // from manifests/results by the crawler's safeOptions().
    let cookieHeader = null;
    try {
      const host = targetUrl ? new URL(targetUrl).hostname.toLowerCase() : '';
      let cookies = [];
      try {
        const result = await send('Network.getCookies', targetUrl ? { urls: [targetUrl] } : {});
        cookies = result.cookies || [];
      } catch { /* fall through to Storage.getCookies */ }
      if (!cookies.length) {
        const result = await send('Storage.getCookies', {});
        cookies = (result.cookies || []).filter((cookie) => {
          const domain = String(cookie.domain || '').replace(/^\./, '').toLowerCase();
          return host && (host === domain || host.endsWith(`.${domain}`));
        });
      }
      const nowSeconds = Date.now() / 1000;
      const pairs = cookies
        .filter((cookie) => cookie.name && (cookie.expires == null || cookie.expires < 0 || cookie.expires > nowSeconds))
        .map((cookie) => `${cookie.name}=${cookie.value ?? ''}`);
      if (pairs.length) cookieHeader = [...new Set(pairs)].join('; ');
    } catch (error) {
      limitations.push({ code: 'cdp_cookies_unavailable', message: `Could not read browser cookies for this session: ${error.message}` });
    }
    return { urls: [...urls], cookies: cookieHeader, limitations };
  } catch (error) {
    limitations.push({ code: 'cdp_capture_failed', message: error.message });
    return { urls: [...urls], cookies: null, limitations };
  } finally {
    try { socket?.close(); } catch { /* already closed */ }
  }
}
