import { buildMeshGlb, trianglePrimitive, triangleNormal } from './mesh.js';
import { FormatError, toBuffer } from './glb.js';

function validNormal(normal) {
  return normal && Math.hypot(...normal) > 1e-12 ? normal : null;
}

function binaryTriangles(buffer) {
  if (buffer.length < 84) return null;
  const count = buffer.readUInt32LE(80);
  const expected = 84 + count * 50;
  if (count === 0 || expected > buffer.length) return null;
  // Accept trailing bytes, but never treat an arbitrary ASCII file as binary.
  if (expected < buffer.length && buffer.subarray(0, 5).toString('latin1') === 'solid') return null;
  const triangles = [];
  for (let i = 0; i < count; i++) {
    const offset = 84 + i * 50;
    const normal = [buffer.readFloatLE(offset), buffer.readFloatLE(offset + 4), buffer.readFloatLE(offset + 8)];
    const vertices = [];
    for (let v = 0; v < 3; v++) {
      const p = offset + 12 + v * 12;
      vertices.push([buffer.readFloatLE(p), buffer.readFloatLE(p + 4), buffer.readFloatLE(p + 8)]);
    }
    triangles.push({ normal: validNormal(normal), vertices });
  }
  return triangles;
}

function asciiTriangles(text) {
  const triangles = [];
  let normal = null;
  let vertices = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (/^facet\s+normal/i.test(line)) {
      const values = line.split(/\s+/).slice(2, 5).map(Number);
      normal = values.length === 3 && values.every(Number.isFinite) ? values : null;
      vertices = [];
    } else if (/^vertex\s+/i.test(line)) {
      const values = line.split(/\s+/).slice(1, 4).map(Number);
      if (values.length === 3 && values.every(Number.isFinite)) vertices.push(values);
      if (vertices.length === 3) {
        triangles.push({ normal, vertices });
        vertices = [];
      }
    } else if (/^endsolid/i.test(line)) {
      normal = null;
      vertices = [];
    }
  }
  return triangles;
}

export function parseStl(buffer) {
  buffer = toBuffer(buffer, 'STL');
  const binary = binaryTriangles(buffer);
  if (binary) return { format: 'binary', triangles: binary };
  const text = buffer.toString('utf8');
  const triangles = asciiTriangles(text);
  if (!triangles.length) throw new FormatError('invalid_stl', 'STL contains no valid triangles');
  return { format: 'ascii', triangles };
}

export function convertStl(buffer) {
  const parsed = parseStl(buffer);
  const corners = [];
  for (const triangle of parsed.triangles) {
    const [a, b, c] = triangle.vertices;
    const computed = triangleNormal(a, b, c);
    const normal = validNormal(triangle.normal) || computed;
    corners.push(
      { p: a, n: normal },
      { p: b, n: normal },
      { p: c, n: normal },
    );
  }
  const primitive = trianglePrimitive(corners);
  const result = buildMeshGlb({ name: 'STL mesh', primitives: [primitive] });
  return { ...result, sourceFormat: parsed.format, triangleCount: parsed.triangles.length, limitations: [] };
}
