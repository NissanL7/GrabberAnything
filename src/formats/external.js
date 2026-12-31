import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { FormatError, parseGlb, toBuffer } from './glb.js';

function run(command, args, timeout) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) child.kill('SIGKILL');
    }, timeout);
    child.stdout.on('data', (chunk) => { if (stdout.length < 16384) stdout += chunk.toString(); });
    child.stderr.on('data', (chunk) => { if (stderr.length < 16384) stderr += chunk.toString(); });
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`${command} exited with code ${code}: ${stderr.trim() || stdout.trim()}`));
    });
  });
}

/**
 * Optional local converter bridge. Commands are invoked without a shell and
 * with fixed argument arrays; no website content is interpreted as a command.
 */
export async function convertExternal(format, buffer, options = {}) {
  buffer = toBuffer(buffer, format);
  const custom = options.converterCommands?.[format];
  const command = custom?.command || (options.converter === 'assimp' || options.converter === 'auto' ? 'assimp' : null);
  if (!command) {
    throw new FormatError('converter_unavailable', `${format} conversion needs a local converter such as Assimp`, {
      format,
      hint: 'Install Assimp and put it on PATH, or configure converterCommands in the library API.',
    });
  }
  const temp = await mkdtemp(path.join(os.tmpdir(), 'grabberanything-'));
  try {
    const input = path.join(temp, `input.${format}`);
    const output = path.join(temp, 'output.glb');
    await writeFile(input, buffer);
    let args;
    if (custom?.args) args = custom.args.map((arg) => String(arg).replaceAll('{input}', input).replaceAll('{output}', output));
    else if (path.basename(command).toLowerCase().includes('blender')) {
      const importCommand = format === 'blend'
        ? `bpy.ops.wm.open_mainfile(filepath=${JSON.stringify(input)})`
        : `bpy.ops.import_scene.fbx(filepath=${JSON.stringify(input)})`;
      args = ['--background', '--python-expr', `${importCommand}; bpy.ops.export_scene.gltf(filepath=${JSON.stringify(output)}, export_format='GLB')`];
    } else if (path.basename(command).toLowerCase().includes('fbx2gltf')) {
      args = ['-i', input, '-o', output];
    } else {
      args = ['export', input, output];
    }
    try {
      await run(command, args, options.converterTimeout || 120000);
    } catch (error) {
      if (error.code === 'ENOENT') {
        throw new FormatError('converter_unavailable', `Converter ${command} was not found on PATH`, { format, hint: `Install ${command} or configure converterCommands.` });
      }
      throw new FormatError('converter_failed', error.message, { format, command });
    }
    try {
      const glb = await readFile(output);
      parseGlb(glb);
      return glb;
    } catch (error) {
      if (error instanceof FormatError) throw error;
      throw new FormatError('converter_output_missing', `${command} did not produce a valid GLB at ${output}: ${error.message}`, { format });
    }
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
