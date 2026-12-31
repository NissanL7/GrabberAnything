# GrabberAnything

**An AI-usable web asset grabber with a GLB-first 3D model pipeline.**

GrabberAnything is a local Node.js CLI, library, and Model Context Protocol (MCP)
server. Give it a website you are authorized to archive and it can:

- discover assets in HTML, CSS, JavaScript, glTF manifests, XML, sitemaps, and
  JSON embedded in viewer/data containers;
- retain explicitly referenced opaque assets with explicit unknown/proprietary
  format limitations instead of silently dropping them;
- optionally follow same-origin pages and capture JavaScript/WebGL network requests
  through a user-supplied Chrome DevTools Protocol endpoint;
- download models, textures, HDRIs, audio, video, fonts, shaders, documents, data,
  and archives;
- preserve valid GLB files and convert glTF, OBJ, STL, and PLY models to GLB;
- pack glTF `.bin` buffers and images into a self-contained GLB;
- retain original files and return structured evidence when a format needs an
  external converter or cannot be inspected.

> **Authorization matters.** Use this only on sites you own, have permission to
> archive, or whose assets are licensed for reuse. Do not use it to bypass
> authentication, paywalls, DRM, robots.txt, or other access controls. See
> [DISCLAIMER.md](DISCLAIMER.md).

## Quick start

Requires Node.js 22 or newer.

```bash
npm install
npm link

# Grab models and textures from an authorized demo/site
ga grab https://example.com --types model,texture --out ./grabbed

# Follow internal pages, inspect JS/CSS, and preview before downloading
ga discover https://example.com --crawl-pages --max-pages 20 --dry-run

# Grab one model URL; OBJ/glTF/STL/PLY become GLB when supported
ga grab-url https://example.com/models/robot.obj --out ./models

# Inspect a local or remote model
ga inspect ./models/robot.glb

# Convert a local file
ga convert ./models/robot.obj -o ./models/robot.glb
```

The command is also available as `node src/cli.js` without linking the package.
Run `ga --help` for all flags.

### Example: a Three.js/model-viewer page

```bash
ga grab https://your-authorized-site.test/product \
  --types model,texture,environment \
  --crawl-pages --max-pages 10 \
  --out ./grabbed/product
```

The crawler still inspects CSS and JavaScript when `--types model` is selected,
so a model referenced only by a script is not missed merely because the script
itself is not downloaded.

## MCP for AI agents

Start the stdio server from this repository:

```bash
node src/cli.js mcp
```

Example `mcp.json` (replace the path with an absolute path on your machine):

```json
{
  "mcpServers": {
    "grabberanything": {
      "command": "node",
      "args": ["/absolute/path/to/GrabberAnything/src/cli.js", "mcp"]
    }
  }
}
```

The repository also includes a relative-path [mcp.json](mcp.json) for use with
the project as the working directory. The server speaks JSON-RPC over stdio,
supports both legacy initialize-based MCP clients and the 2026 per-request
metadata/`server/discover` flow, and exposes these tools:

| Tool | Purpose |
| --- | --- |
| `grab_assets` | Discover and download a website's assets; models become GLB where supported. |
| `discover_assets` | Plan a grab and inspect coverage without downloading assets. |
| `grab_url` | Download one asset URL. |
| `inspect_model` | Inspect a local file or remote model and report facts/limits. |
| `convert_model` | Convert a local file or URL to a `.glb` destination. |
| `list_formats` | List native, external, and detection-only format support. |
| `doctor` | Check runtime capabilities and optional converters. |

Tool replies contain both text JSON and `structuredContent`. Errors use MCP's
`isError` result convention. Read `limitations` and `warnings` before telling a
user that a site was completely grabbed.

A useful agent prompt is in [SKILL.md](SKILL.md).

## Format support

“Any website” is a best-effort goal, not a guarantee. Support depends on the
format, the page's delivery mechanism, and available local converters.

| Input | Behavior |
| --- | --- |
| `.glb` | Validates header/chunks and preserves the original bytes. |
| `.gltf` | Fetches core buffer/image dependencies and packs them into GLB. Remote documents cannot use `file:` dependencies; local conversion may use local files. |
| `.obj` | Builds indexed triangle geometry; handles common MTL `Kd`, `Ns`, `d`, and `map_Kd` materials. |
| `.stl` | Handles ASCII and binary triangle meshes. |
| `.ply` | Handles ASCII and binary little/big-endian polygon meshes with common vertex properties. |
| `.fbx`, `.dae`, `.3ds`, `.blend`, `.usd*`, `.x`, `.md5*`, `.skp`, `.ifc`, CAD formats | Detected; conversion uses a local Assimp or Blender-compatible converter when configured/available. |
| `.vrm` | GLB/VRM containers are handled by the GLB path; JSON VRM uses glTF packing. |
| `.binz` / proprietary viewer containers | Identified and optionally archived as opaque `other` assets. They are never decoded or represented as GLB; results include `unsupported_model_format`. |
| PNG/JPEG/WebP/AVIF/KTX/DDS/HDR/EXR and other textures | Downloaded as assets; GPU texture payloads are not decoded. |
| Audio, video, fonts, shaders, documents, JSON/XML/CSV, archives | Downloaded with extension/MIME/content detection. |

If conversion is unavailable or a source is invalid, the downloader saves the
original under a `source/` directory and marks the result `saved-source` with an
actionable error. It never silently labels an unconverted file as GLB. A failed
target or selected asset makes the evidence envelope `ok:false` and gives CLI
and MCP callers an error status; the manifest still retains partial results.

Known limits are intentional and visible in results: ZIP/other archives are
downloaded but not unpacked; PLY point clouds without faces are not converted;
OBJ materials cover a common MTL subset rather than every MTL feature; custom
glTF extension resources are not automatically fetched; and CDP captures network
URLs, not arbitrary runtime-generated GPU buffers. Unknown and proprietary
containers are preserved as opaque bytes when selected, with a limitation rather
than a false GLB success. AWS WAF challenges and empty target responses return
coded errors instead of looking like empty successful crawls. Authentication
cookies and DRM circumvention are not provided.

### Optional converters

```bash
# Check what is available
ga doctor

# Assimp is the default external bridge when present
# Blender can also be configured through the library API.
```

For library use, `converterCommands` can map a format to `{ command, args }`.
Arguments support `{input}` and `{output}` placeholders. Commands are spawned
without a shell. External converters are optional and are never downloaded or
bundled by this project.

## Browser-rendered and WebGL sites

Static extraction works for ordinary HTML/CSS/JS references. For assets created
only after JavaScript runs, provide a Chrome DevTools Protocol websocket URL:

```bash
ga grab https://your-authorized-site.test \
  --cdp-url ws://127.0.0.1:9222/devtools/page/TARGET_ID \
  --wait 5000 --types model,texture
```

The capture enables `Network`, `Page`, and `Runtime`, navigates the supplied page
target, and listens for request/response events plus resource/DOM URLs. A
browser-level websocket is also attempted through flattened target sessions.
CDP is opt-in and requires a browser you control. It returns metadata only: it
never reads browser response bodies or reuses cookies/authorization headers.
Credential-bearing URLs, unsuccessful responses, and `blob:`/`data:` URLs are
skipped with limitations; normal HTTP, robots, and redirect policy checks still
apply before any download. WAF, login, and other access-control failures are not
hidden by a browser capture.

If a preview exists only as a browser `blob:` or in-memory object, use the
site's legitimate **Download** option when one is available and authorized, then
convert that local file with GrabberAnything:

```bash
ga convert ./downloads/avatar.vrm -o ./grabbed/avatar.glb
```

The MCP `convert_model` tool accepts the same local file path. This fallback does
not extract or decrypt browser-only data; it only processes a file you obtained
through an authorized download.

## Options

| Option | Default | Meaning |
| --- | --- | --- |
| `--out <dir>` | `./grabbed` | Output root |
| `--types <list>` | all | Download categories; discovery remains recursive |
| `--concurrency <n>` | 8 | Parallel downloads |
| `--crawl-pages` | off | Follow same-origin HTML links |
| `--max-pages <n>` | 20 | Page crawl cap |
| `--max-depth <n>` | 2 | Page crawl depth |
| `--max-assets <n>` | 500 | Discovery cap |
| `--max-bytes <n>` | 104857600 | Per-file byte cap; positive values are honored |
| `--max-text-bytes <n>` | 8388608 | Parsed HTML/CSS/JS/manifest byte cap |
| `--same-domain` | off | Restrict discovery, dependencies, and redirects to the target origin |
| `--no-deep-css` / `--no-deep-js` | off | Disable nested text parsing |
| `--no-manifests` | off | Disable glTF/JSON/XML manifest following |
| `--sitemap` | off | Enqueue `/sitemap.xml` URLs |
| `--include` / `--exclude` | none | URL regex filters for discovered assets; the seed page remains eligible unless explicitly excluded or blocked by robots/same-domain policy |
| `--dry-run` | off | Plan without downloading asset bytes |
| `--no-resume` | off | Re-download existing outputs |
| `--no-keep-source` | off | Do not retain converted source files |
| `--no-robots` | off | Disable robots.txt enforcement (use only when authorized) |
| `--cdp-url` / `--wait` | none / 5000 | Optional browser capture |

## Output and evidence

Files are written below a deterministic, sanitized host/category/path layout.
A URL hash prevents collisions. `manifest.json` contains:

- discovered assets and their sources;
- selected download results, output paths, sizes, and SHA-256 hashes;
- pages visited and coverage statistics;
- conversion facts, warnings, and limitations;
- a sanitized copy of the run options;
- an `ok`/`error` status consistent with the evidence envelope.

Target fetch failures, failed downloads, and failed conversions are not reported
as successful empty runs. Optional dependency and parse limitations remain
visible without discarding successful assets.

The library API returns the same evidence envelope as MCP:

```js
import { grab, discover, inspectTarget, convertTarget } from './src/index.js';

const result = await grab('https://your-authorized-site.test', {
  outDir: './grabbed',
  types: ['model', 'texture'],
  crawlPages: true,
});
console.log(result.data.stats, result.data.limitations);
```

## Development and tests

```bash
npm test
npm run test:watch
```

Tests use synthetic models and local HTTP servers; no third-party site is
contacted. The main modules are:

- `src/discovery/` — HTML/CSS/JS/manifest extraction and optional CDP capture;
- `src/formats/` — detection, GLB validation/packing, native converters, external bridge;
- `src/core/` — bounded HTTP, crawler, paths, options, target I/O, evidence;
- `src/mcp/` — JSON-RPC stdio server and tool schemas;
- `src/cli.js` — command-line interface.

## Research and design references

The implementation was informed by the patterns in these projects, not by
copying their code:

- [morluto/rea](https://github.com/morluto/rea) — structured evidence, explicit
  coverage limits, CLI/MCP tool contracts, and static artifact inspection.
- [R4V3NSH4D0W/assets_grabber](https://github.com/R4V3NSH4D0W/assets_grabber) —
  deep HTML/CSS/JS extraction, recursive crawling, concurrent downloads, resume,
  dry-run, and organized output.
- [Khronos glTF 2.0 specification](https://registry.khronos.org/glTF/specs/2.0/glTF-2.0.html)
  — GLB chunks, buffers, buffer views, and padding.
- [Model Context Protocol tools specification](https://modelcontextprotocol.io/specification/2025-11-25/server/tools)
  — tool discovery and structured/error results.
- [Chrome DevTools Protocol Network domain](https://chromedevtools.github.io/devtools-protocol/1-2/Network/)
  — request lifecycle events used by optional browser capture.

## License

MIT. See [LICENSE](LICENSE) and [DISCLAIMER.md](DISCLAIMER.md).
