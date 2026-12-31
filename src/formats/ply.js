import { buildMeshGlb, trianglePrimitive, triangleNormal } from './mesh.js';
import { FormatError, toBuffer } from './glb.js';

const TYPE_SIZES = {
  char: 1, int8: 1, uchar: 1, uint8: 1,
  short: 2, int16: 2, ushort: 2, uint16: 2,
  int: 4, int32: 4, uint: 4, uint32: 4,
  float: 4, float32: 4, double: 8, float64: 8,
};
const INTEGER_TYPES = new Set(['char', 'int8', 'uchar', 'uint8', 'short', 'int16', 'ushort', 'uint16', 'int', 'int32', 'uint', 'uint32']);

function propertyType(name) {
  return TYPE_SIZES[name] ? name : null;
}

function parseHeader(buffer) {
  const marker = Buffer.from('end_header');
  const end = buffer.indexOf(marker);
  if (end < 0) throw new Error('PLY header has no end_header');
  let headerEnd = end + marker.length;
  if (buffer[headerEnd] === 13) headerEnd++;
  if (buffer[headerEnd] === 10) headerEnd++;
  const header = buffer.subarray(0, end).toString('utf8');
  const lines = header.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines[0] !== 'ply') throw new Error('Invalid PLY signature');
  const formatLine = lines.find((line) => line.startsWith('format '));
  if (!formatLine) throw new Error('PLY format is missing');
  const format = formatLine.split(/\s+/)[1];
  const elements = [];
  let current = null;
  for (const line of lines.slice(1)) {
    const parts = line.split(/\s+/);
    if (parts[0] === 'element') {
      const count = Number(parts[2]);
      if (!parts[1] || !Number.isSafeInteger(count) || count < 0) throw new Error(`Invalid PLY element ${parts[1] || ''} count`);
      current = { name: parts[1], count, properties: [] };
      elements.push(current);
    } else if (parts[0] === 'property' && current) {
      if (parts[1] === 'list') {
        const countType = propertyType(parts[2]);
        const type = propertyType(parts[3]);
        if (!INTEGER_TYPES.has(countType) || !type) throw new Error('PLY list property has an invalid type');
        current.properties.push({ list: true, countType, type, name: parts[4] });
      } else {
        const type = propertyType(parts[1]);
        if (!type) throw new Error(`Unsupported PLY property type ${parts[1] || ''}`);
        current.properties.push({ list: false, type, name: parts[2] });
      }
    }
  }
  return { format, elements, headerEnd };
}

function readScalar(view, offset, type, littleEndian) {
  const size = TYPE_SIZES[type];
  if (offset + size > view.byteLength) throw new Error('PLY binary data is truncated');
  switch (type) {
    case 'char': case 'int8': return view.getInt8(offset);
    case 'uchar': case 'uint8': return view.getUint8(offset);
    case 'short': case 'int16': return view.getInt16(offset, littleEndian);
    case 'ushort': case 'uint16': return view.getUint16(offset, littleEndian);
    case 'int': case 'int32': return view.getInt32(offset, littleEndian);
    case 'uint': case 'uint32': return view.getUint32(offset, littleEndian);
    case 'float': case 'float32': return view.getFloat32(offset, littleEndian);
    case 'double': case 'float64': return view.getFloat64(offset, littleEndian);
    default: throw new Error(`Unsupported PLY property type ${type}`);
  }
}

function parseAscii(buffer, header) {
  const text = buffer.subarray(header.headerEnd).toString('utf8');
  const tokens = text.split(/\s+/).filter(Boolean);
  let cursor = 0;
  const elements = [];
  const number = () => {
    if (cursor >= tokens.length) throw new Error('PLY ASCII data is truncated');
    const value = Number(tokens[cursor++]);
    if (!Number.isFinite(value)) throw new Error('PLY ASCII data contains a non-finite number');
    return value;
  };
  for (const element of header.elements) {
    // Every property-bearing row needs at least one token. Also bound
    // property-less rows by the available token count so they cannot cause an
    // allocation/iteration attack with a tiny input file.
    if (element.count > Math.max(1, tokens.length - cursor)) {
      throw new Error(`PLY element ${element.name} count exceeds available ASCII data`);
    }
    const rows = [];
    for (let i = 0; i < element.count; i++) {
      const row = {};
      for (const property of element.properties) {
        if (property.list) {
          const count = number();
          if (!Number.isSafeInteger(count) || count < 0) throw new Error('PLY list count must be a non-negative integer');
          if (count > tokens.length - cursor) throw new Error('PLY list exceeds available ASCII data');
          const values = [];
          for (let j = 0; j < count; j++) values.push(number());
          row[property.name] = values;
        } else {
          row[property.name] = number();
        }
      }
      rows.push(row);
    }
    elements.push({ name: element.name, rows });
  }
  return elements;
}

function parseBinary(buffer, header) {
  const littleEndian = header.format === 'binary_little_endian';
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  let offset = header.headerEnd;
  const elements = [];
  function scalar(type) {
    const value = readScalar(view, offset, type, littleEndian);
    offset += TYPE_SIZES[type];
    return value;
  }
  for (const element of header.elements) {
    const minimumRowSize = element.properties.reduce((size, property) => {
      return size + TYPE_SIZES[property.list ? property.countType : property.type];
    }, 0);
    const remaining = view.byteLength - offset;
    if (minimumRowSize === 0 && element.count > 0) throw new Error(`PLY element ${element.name} has no readable properties`);
    if (minimumRowSize && element.count > Math.floor(remaining / minimumRowSize)) {
      throw new Error(`PLY element ${element.name} is truncated`);
    }
    const rows = [];
    for (let i = 0; i < element.count; i++) {
      const row = {};
      for (const property of element.properties) {
        if (property.list) {
          const count = scalar(property.countType);
          if (!Number.isSafeInteger(count) || count < 0) throw new Error('PLY list count must be a non-negative integer');
          const itemSize = TYPE_SIZES[property.type];
          if (count > Math.floor((view.byteLength - offset) / itemSize)) throw new Error('PLY list is truncated');
          const values = [];
          for (let j = 0; j < count; j++) values.push(scalar(property.type));
          row[property.name] = values;
        } else {
          row[property.name] = scalar(property.type);
        }
      }
      rows.push(row);
    }
    elements.push({ name: element.name, rows });
  }
  return elements;
}

function parsePlyUnsafe(buffer) {
  buffer = toBuffer(buffer, 'PLY');
  const header = parseHeader(buffer);
  if (!['ascii', 'binary_little_endian', 'binary_big_endian'].includes(header.format)) {
    throw new Error(`Unsupported PLY format ${header.format}`);
  }
  const elements = header.format === 'ascii' ? parseAscii(buffer, header) : parseBinary(buffer, header);
  const vertices = elements.find((element) => element.name === 'vertex')?.rows || [];
  const faces = elements.find((element) => element.name === 'face')?.rows || [];
  if (!vertices.length) throw new Error('PLY contains no vertices');
  return { header, vertices, faces };
}

export function parsePly(buffer) {
  try {
    return parsePlyUnsafe(buffer);
  } catch (error) {
    if (error instanceof FormatError) throw error;
    const value = error || {};
    throw new FormatError(value.code || 'invalid_ply', value.message || String(error));
  }
}

export function convertPly(buffer) {
  const { vertices, faces } = parsePly(buffer);
  const corners = [];
  for (const face of faces) {
    const indices = face.vertex_indices || face.vertex_index;
    if (!Array.isArray(indices) || indices.length < 3) continue;
    for (let i = 1; i < indices.length - 1; i++) {
      const triangleIndices = [indices[0], indices[i], indices[i + 1]];
      const points = triangleIndices.map((index) => vertices[index]);
      if (points.some((point) => !point)) continue;
      const p = points.map((point) => [point.x, point.y, point.z]);
      if (p.some((point) => point.some((value) => !Number.isFinite(value)))) continue;
      const computed = triangleNormal(...p);
      const n = points.map((point) => {
        const normal = [point.nx, point.ny, point.nz];
        return normal.every(Number.isFinite) && Math.hypot(...normal) > 1e-12 ? normal : computed;
      });
      const uv = points.map((point) => [point.u ?? point.s ?? point.texture_u ?? 0, point.v ?? point.t ?? point.texture_v ?? 0]);
      corners.push({ p: p[0], n: n[0], uv: uv[0] }, { p: p[1], n: n[1], uv: uv[1] }, { p: p[2], n: n[2], uv: uv[2] });
    }
  }
  // PLY files without faces are commonly point clouds; make one triangle per
  // consecutive triple only when explicitly requested by having no faces is
  // not safe, so report that limitation instead of inventing geometry.
  if (!corners.length) throw new FormatError('invalid_ply', 'PLY contains no polygonal faces');
  const result = buildMeshGlb({ name: 'PLY mesh', primitives: [trianglePrimitive(corners)] });
  return { ...result, vertexCount: vertices.length, faceCount: faces.length, limitations: [] };
}
