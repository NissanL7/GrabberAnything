import test from 'node:test';
import assert from 'node:assert/strict';
import { extractHtmlAssets, extractCssAssets, extractJsAssets, extractManifestAssets, extractSitemapUrls } from '../src/discovery/extract.js';

test('HTML extraction finds model viewer, metadata, inline JS, and pages', () => {
  const result = extractHtmlAssets(`
    <link rel="stylesheet" href="/site.css">
    <meta property="og:image" content="/og.png">
    <model-viewer src="/models/a.glb" poster="/poster.png"></model-viewer>
    <script>const other = './models/b.obj';</script>
    <a href="/about">About</a><a href="/models/c.fbx">Model</a>
  `, 'https://site.test/start', { crawlPages: true });
  const urls = result.assets.map((asset) => asset.url);
  assert.ok(urls.includes('https://site.test/models/a.glb'));
  assert.ok(urls.includes('https://site.test/models/b.obj'));
  assert.ok(urls.includes('https://site.test/og.png'));
  assert.ok(result.pages.some((page) => page.url === 'https://site.test/about'));
});

test('CSS and JS extraction resolve nested references', () => {
  const css = extractCssAssets('@import "theme.css"; .hero { background: url(../img/hero.webp); }', 'https://site.test/css/site.css');
  assert.deepEqual(css.map((item) => item.url).sort(), ['https://site.test/css/theme.css', 'https://site.test/img/hero.webp'].sort());
  const js = extractJsAssets('import x from "./module.js"; fetch("../models/d.glb");', 'https://site.test/js/app.js');
  assert.ok(js.some((item) => item.url === 'https://site.test/js/module.js'));
  assert.ok(js.some((item) => item.url === 'https://site.test/models/d.glb'));
});

test('glTF manifest extraction includes buffer and image dependencies', () => {
  const result = extractManifestAssets(JSON.stringify({
    asset: { version: '2.0' }, buffers: [{ uri: 'mesh.bin', byteLength: 4 }], images: [{ uri: 'texture.png' }],
  }), 'https://site.test/models/a.gltf', 'gltf');
  assert.ok(result.some((item) => item.url === 'https://site.test/models/mesh.bin' && item.category === 'data'));
  assert.ok(result.some((item) => item.url === 'https://site.test/models/texture.png' && item.category === 'texture'));
});

test('sitemap loc extraction ignores non-HTTP values', () => {
  assert.deepEqual(extractSitemapUrls('<urlset><url><loc>https://site.test/a</loc></url><url><loc>file:///bad</loc></url></urlset>'), ['https://site.test/a']);
});
