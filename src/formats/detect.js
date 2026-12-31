import path from 'node:path';

/** Extension -> asset category and normalized format id. */
export const EXTENSIONS = Object.freeze({
  glb: ['model', 'glb'],
  gltf: ['model', 'gltf'],
  obj: ['model', 'obj'],
  mtl: ['data', 'mtl'],
  fbx: ['model', 'fbx'],
  stl: ['model', 'stl'],
  ply: ['model', 'ply'],
  dae: ['model', 'dae'],
  collada: ['model', 'dae'],
  '3ds': ['model', '3ds'],
  blend: ['model', 'blend'],
  usd: ['model', 'usd'],
  usda: ['model', 'usda'],
  usdc: ['model', 'usdc'],
  usdz: ['model', 'usdz'],
  vrm: ['model', 'vrm'],
  x: ['model', 'x'],
  md5mesh: ['model', 'md5mesh'],
  md5anim: ['model', 'md5anim'],
  skp: ['model', 'skp'],
  ifc: ['model', 'ifc'],
  step: ['model', 'step'],
  stp: ['model', 'step'],
  iges: ['model', 'iges'],
  igs: ['model', 'iges'],
  brep: ['model', 'brep'],
  png: ['texture', 'png'],
  jpg: ['texture', 'jpg'],
  jpeg: ['texture', 'jpg'],
  webp: ['texture', 'webp'],
  avif: ['texture', 'avif'],
  gif: ['image', 'gif'],
  bmp: ['image', 'bmp'],
  tiff: ['image', 'tiff'],
  tif: ['image', 'tiff'],
  svg: ['image', 'svg'],
  ico: ['image', 'ico'],
  jxl: ['image', 'jxl'],
  hdr: ['environment', 'hdr'],
  exr: ['environment', 'exr'],
  ktx: ['texture', 'ktx'],
  ktx2: ['texture', 'ktx2'],
  dds: ['texture', 'dds'],
  basis: ['texture', 'basis'],
  mp3: ['audio', 'mp3'],
  wav: ['audio', 'wav'],
  ogg: ['audio', 'ogg'],
  oga: ['audio', 'ogg'],
  flac: ['audio', 'flac'],
  aac: ['audio', 'aac'],
  m4a: ['audio', 'm4a'],
  opus: ['audio', 'opus'],
  mp4: ['video', 'mp4'],
  webm: ['video', 'webm'],
  mov: ['video', 'mov'],
  mkv: ['video', 'mkv'],
  avi: ['video', 'avi'],
  m4v: ['video', 'mp4'],
  woff: ['font', 'woff'],
  woff2: ['font', 'woff2'],
  ttf: ['font', 'ttf'],
  otf: ['font', 'otf'],
  eot: ['font', 'eot'],
  css: ['style', 'css'],
  js: ['script', 'js'],
  mjs: ['script', 'js'],
  cjs: ['script', 'js'],
  pdf: ['document', 'pdf'],
  doc: ['document', 'doc'],
  docx: ['document', 'docx'],
  xls: ['document', 'xls'],
  xlsx: ['document', 'xlsx'],
  ppt: ['document', 'ppt'],
  pptx: ['document', 'pptx'],
  txt: ['document', 'txt'],
  md: ['document', 'md'],
  // Email messages are first-class assets (e.g. archiving your own
  // disposable-inbox export). `.msg` is binary Outlook; the rest are text.
  eml: ['email', 'eml'],
  mbox: ['email', 'mbox'],
  msg: ['email', 'msg'],
  emlx: ['email', 'emlx'],
  ics: ['data', 'ics'],
  vcf: ['data', 'vcf'],
  json: ['data', 'json'],
  xml: ['data', 'xml'],
  csv: ['data', 'csv'],
  yaml: ['data', 'yaml'],
  yml: ['data', 'yaml'],
  zip: ['archive', 'zip'],
  rar: ['archive', 'rar'],
  '7z': ['archive', '7z'],
  tar: ['archive', 'tar'],
  gz: ['archive', 'gz'],
  // Sketchfab's public viewer uses this proprietary container. It is useful
  // to identify and archive the bytes, but it is deliberately not a model
  // conversion format: no decoder is implied by recognizing the suffix.
  binz: ['other', 'binz'],
  glsl: ['shader', 'glsl'],
  vert: ['shader', 'glsl'],
  frag: ['shader', 'glsl'],
  wgsl: ['shader', 'wgsl'],
  hlsl: ['shader', 'hlsl'],
});

export const MODEL_FORMATS = new Set([
  'glb', 'gltf', 'obj', 'fbx', 'stl', 'ply', 'dae', '3ds', 'blend',
  'usd', 'usda', 'usdc', 'usdz', 'vrm', 'x', 'md5mesh', 'md5anim', 'skp',
  'ifc', 'step', 'iges', 'brep',
]);

export const TEXT_FORMATS = new Set([
  'gltf', 'obj', 'mtl', 'dae', 'usda', 'ifc', 'step', 'iges', 'md5mesh',
  'md5anim', 'css', 'js', 'json', 'xml', 'csv', 'yaml', 'svg', 'txt', 'md',
  'glsl', 'wgsl', 'hlsl', 'stl', 'ply', 'x', 'eml', 'mbox', 'emlx', 'ics', 'vcf',
]);

const MIME_FORMATS = Object.freeze({
  'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/png': 'png', 'image/webp': 'webp',
  'image/avif': 'avif', 'image/gif': 'gif', 'image/bmp': 'bmp', 'image/tiff': 'tiff',
  'image/svg+xml': 'svg', 'image/x-icon': 'ico', 'image/vnd.microsoft.icon': 'ico',
  'image/jxl': 'jxl', 'image/vnd.radiance': 'hdr', 'image/hdr': 'hdr',
  'image/x-exr': 'exr', 'image/exr': 'exr',
  'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/wav': 'wav', 'audio/x-wav': 'wav',
  'audio/ogg': 'ogg', 'audio/flac': 'flac', 'audio/aac': 'aac', 'audio/mp4': 'm4a',
  'audio/x-m4a': 'm4a', 'audio/opus': 'opus',
  'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov',
  'video/x-matroska': 'mkv', 'video/x-msvideo': 'avi',
  'font/woff': 'woff', 'font/woff2': 'woff2', 'font/ttf': 'ttf', 'font/otf': 'otf',
  'application/font-woff': 'woff', 'application/font-woff2': 'woff2',
  'text/html': 'html', 'text/css': 'css', 'application/javascript': 'js',
  'text/javascript': 'js', 'application/json': 'json', 'application/xml': 'xml', 'text/xml': 'xml',
  'message/rfc822': 'eml', 'message/global': 'eml',
  'application/vnd.ms-outlook': 'msg', 'text/calendar': 'ics', 'text/vcard': 'vcf',
  'text/x-vcard': 'vcf',
});

function formatForMime(mime, extension, fallback = 'bin') {
  const normalized = String(mime || '').split(';')[0].trim().toLowerCase();
  return MIME_FORMATS[normalized] || extension || fallback;
}

export function extensionOf(url) {
  try {
    const pathname = new URL(url).pathname;
    const ext = path.posix.extname(pathname).slice(1).toLowerCase();
    return ext || '';
  } catch {
    return path.extname(String(url)).slice(1).toLowerCase();
  }
}

export function classifyUrl(url) {
  const ext = extensionOf(url);
  const entry = EXTENSIONS[ext];
  if (entry) return { category: entry[0], format: entry[1], extension: ext, confidence: 'extension' };
  return { category: 'other', format: 'unknown', extension: ext, confidence: 'unknown' };
}

function startsWithAscii(buffer, text) {
  return buffer.subarray(0, Buffer.byteLength(text)).toString('latin1') === text;
}

function looksLikeText(buffer) {
  const sample = buffer.subarray(0, Math.min(buffer.length, 4096));
  if (!sample.length) return false;
  let controls = 0;
  for (const byte of sample) {
    if (byte === 0) return false;
    if (byte < 7 || (byte > 13 && byte < 32)) controls++;
  }
  return controls / sample.length < 0.02;
}

/** Content sniffing for extensionless URLs and mislabeled downloads. */
export function sniff(buffer, url = '', contentType = '') {
  const ext = extensionOf(url);
  const classified = classifyUrl(url);
  const mime = String(contentType || '').toLowerCase();
  let format = classified.format;
  let category = classified.category;
  let confidence = classified.confidence;

  if (buffer.length >= 12 && buffer.readUInt32LE(0) === 0x46546c67) {
    format = 'glb'; category = 'model'; confidence = 'magic';
  } else if (startsWithAscii(buffer, 'Kaydara FBX Binary')) {
    format = 'fbx'; category = 'model'; confidence = 'magic';
  } else if (startsWithAscii(buffer, 'PLY')) {
    format = 'ply'; category = 'model'; confidence = 'magic';
  } else if (startsWithAscii(buffer, 'solid') && /facet\s+normal|vertex/i.test(buffer.subarray(0, 4096).toString('utf8'))) {
    format = 'stl'; category = 'model'; confidence = 'magic';
  } else if (buffer.length >= 8 && buffer.readUInt32BE(0) === 0x89504e47) {
    format = 'png'; category = 'texture'; confidence = 'magic';
  } else if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    format = 'jpg'; category = 'texture'; confidence = 'magic';
  } else if (startsWithAscii(buffer, 'RIFF') && buffer.subarray(8, 12).toString('latin1') === 'WEBP') {
    format = 'webp'; category = 'texture'; confidence = 'magic';
  } else if (startsWithAscii(buffer, 'RIFF') && buffer.subarray(8, 12).toString('latin1') === 'WAVE') {
    format = 'wav'; category = 'audio'; confidence = 'magic';
  } else if (startsWithAscii(buffer, 'RIFF') && buffer.subarray(8, 12).toString('latin1') === 'AVI ') {
    format = 'avi'; category = 'video'; confidence = 'magic';
  } else if (startsWithAscii(buffer, 'OggS')) {
    format = mime.includes('audio') ? 'ogg' : 'ogg'; category = mime.includes('video') ? 'video' : 'audio'; confidence = 'magic';
  } else if (buffer.length >= 4 && buffer.readUInt32BE(0) === 0x1a45dfa3) {
    format = 'webm'; category = 'video'; confidence = 'magic';
  } else if (startsWithAscii(buffer, '%PDF-')) {
    format = 'pdf'; category = 'document'; confidence = 'magic';
  } else if (buffer.length >= 4 && buffer.readUInt32LE(0) === 0x04034b50 && classified.format === 'usdz') {
    format = 'usdz'; category = 'model'; confidence = 'extension';
  } else if (buffer.length >= 4 && buffer.readUInt32LE(0) === 0x04034b50) {
    format = 'zip'; category = 'archive'; confidence = 'magic';
  } else if (startsWithAscii(buffer, 'wOFF')) {
    format = 'woff'; category = 'font'; confidence = 'magic';
  } else if (startsWithAscii(buffer, 'wOF2')) {
    format = 'woff2'; category = 'font'; confidence = 'magic';
  } else if (buffer.length >= 4 && buffer.readUInt32BE(0) === 0x00010000) {
    format = 'ttf'; category = 'font'; confidence = 'magic';
  } else if (looksLikeText(buffer)) {
    const text = buffer.subarray(0, Math.min(buffer.length, 16384)).toString('utf8');
    const trimmed = text.trimStart();
    // RFC 822 / mbox messages (e.g. an inbox "download as .eml" payload served
    // from an extensionless URL). Require several header lines up front so
    // ordinary prose/code that merely mentions "Subject:" is not misread.
    // Only the leading header block counts: lines up to the first blank or
    // non-header line (whitespace-led folds continue the previous header).
    const leadingHeaderNames = (startAt) => {
      const names = [];
      for (const line of trimmed.split(/\r?\n/).slice(startAt, startAt + 40)) {
        if (!line) break;
        if (/^\s/.test(line) && names.length) continue;
        const name = line.match(/^([A-Za-z][\w-]*):\s/)?.[1]?.toLowerCase();
        if (!name) break;
        names.push(name);
      }
      return names;
    };
    const mailHeaderSet = (names) => new Set(names.filter((name) => ['return-path', 'from', 'to', 'cc', 'subject', 'date', 'message-id', 'mime-version', 'content-type'].includes(name)));
    const isMbox = /^From\s+\S+/.test(trimmed);
    const mailHeaders = mailHeaderSet(leadingHeaderNames(isMbox ? 1 : 0));
    if (isMbox && mailHeaders.size >= 1) {
      format = 'mbox'; category = 'email'; confidence = 'content';
    } else if (mailHeaders.size >= 2 && (mailHeaders.has('from') || mailHeaders.has('return-path'))) {
      format = 'eml'; category = 'email'; confidence = 'content';
    } else if (trimmed.startsWith('{') && /["']asset["']\s*:|["']buffers["']\s*:|["']meshes["']\s*:/.test(text)) {
      format = 'gltf'; category = 'model'; confidence = 'content';
    } else if (/^\s*(?:#\s*)?(?:v|vn|vt|f|o|g|usemtl|mtllib)\s+/m.test(text)) {
      format = 'obj'; category = 'model'; confidence = 'content';
    } else if (/^\s*solid\s+/i.test(text) && /facet\s+normal|vertex/i.test(text)) {
      format = 'stl'; category = 'model'; confidence = 'content';
    } else if (/^\s*ply\s*$/m.test(text)) {
      format = 'ply'; category = 'model'; confidence = 'content';
    } else if (/<COLLADA[\s>]/i.test(text)) {
      format = 'dae'; category = 'model'; confidence = 'content';
    } else if (/^\s*<\?xml/i.test(text) && /<svg[\s>]/i.test(text)) {
      format = 'svg'; category = 'image'; confidence = 'content';
    } else if (/^\s*<\?xml/i.test(text)) {
      format = 'xml'; category = 'data'; confidence = 'content';
    }
    if (format === 'unknown' || confidence === 'extension') {
      if (/\b(?:glsl|wgsl|hlsl)\b/.test(text.slice(0, 1000))) {
        format = 'glsl'; category = 'shader'; confidence = 'content';
      } else if (/^\s*(?:@import|from\s+["']|import\s|export\s|const\s|let\s|function\s)/.test(text)) {
        format = 'js'; category = 'script'; confidence = 'content';
      } else if (/^\s*[.#a-zA-Z][^{]*\{[^}]*\}/.test(text)) {
        format = 'css'; category = 'style'; confidence = 'content';
      }
    }
  }

  if ((format === 'unknown' || confidence === 'unknown') && mime) {
    if (mime.includes('model/gltf-binary')) { format = 'glb'; category = 'model'; confidence = 'mime'; }
    else if (mime.includes('model/gltf+json')) { format = 'gltf'; category = 'model'; confidence = 'mime'; }
    else if (mime.includes('image/')) { format = formatForMime(mime, ext); category = 'texture'; confidence = 'mime'; }
    else if (mime.includes('audio/')) { format = formatForMime(mime, ext); category = 'audio'; confidence = 'mime'; }
    else if (mime.includes('video/')) { format = formatForMime(mime, ext); category = 'video'; confidence = 'mime'; }
    else if (mime.includes('font/') || mime.includes('application/font')) { format = formatForMime(mime, ext); category = 'font'; confidence = 'mime'; }
    else if (mime.includes('javascript')) { format = 'js'; category = 'script'; confidence = 'mime'; }
    else if (mime.includes('text/css')) { format = 'css'; category = 'style'; confidence = 'mime'; }
    else if (mime.includes('text/html')) { format = 'html'; category = 'other'; confidence = 'mime'; }
    else if (mime.includes('json')) { format = 'json'; category = 'data'; confidence = 'mime'; }
    else if (mime.includes('xml')) { format = 'xml'; category = 'data'; confidence = 'mime'; }
    else if (mime.includes('message/rfc822') || mime.includes('message/global')) { format = 'eml'; category = 'email'; confidence = 'mime'; }
    else if (mime.includes('vnd.ms-outlook')) { format = 'msg'; category = 'email'; confidence = 'mime'; }
    else if (mime.includes('text/calendar')) { format = 'ics'; category = 'data'; confidence = 'mime'; }
    else if (mime.includes('vcard')) { format = 'vcf'; category = 'data'; confidence = 'mime'; }
  }

  // A known extension is useful, but binary magic wins over a wrong suffix.
  if (confidence === 'magic' || confidence === 'content') {
    return { category, format, extension: format === 'jpg' ? 'jpg' : format, confidence };
  }
  return { ...classified, category, format, confidence };
}

export function isModelFormat(format) {
  return MODEL_FORMATS.has(format);
}

export function isTextFormat(format) {
  return TEXT_FORMATS.has(format) || ['html', 'htm'].includes(format);
}
