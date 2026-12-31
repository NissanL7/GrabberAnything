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
  archives, and email messages (`.eml`/`.mbox`/`.msg`), including following the
  JSON endpoints a JavaScript-driven inbox polls;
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

# Audit a previous grab against its manifest (hashes, missing files, coverage)
ga report ./grabbed

# Statically analyze a JS bundle without executing it
ga analyze-js https://example.com/static/app.js

# Verify the install — Node version, dependencies, and a live MCP probe
# (answers "can an AI client actually connect to this plugin?")
ga check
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
| `doctor` | Check runtime capabilities and optional converters. With `deep: true`, also run full installation checks (entry files, dependency resolution, version consistency). |
| `generate_temp_address` | Generate a local temp address + password (`saved_emails.txt` format). |
| `check_temp_inbox` | Poll a temp-mail provider API mailbox and save messages as `.eml` + attachments. |
| `audit_grab` | Audit a saved grab against its manifest: SHA-256 verification, missing files, path escapes, coverage, and explicit unknowns. |
| `analyze_javascript` | Statically analyze JS (never executed): endpoints with methods, routes, imports, and the source-map pointer, with line numbers and confidence. |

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
| `.eml`, `.mbox`, `.msg`, `.emlx` (category `email`; aliases `mail`/`message`) | Archived byte-for-byte and never labeled GLB. Extensionless downloads are sniffed from RFC 822/mbox headers or the `message/rfc822` MIME type, so an inbox “download message” endpoint still lands under `email/`. Links inside a message’s HTML part are followed during discovery. |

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
target, listens for `Network.requestWillBeSent`, and reads resource/DOM URLs. A
browser-level websocket is also attempted through flattened target sessions.
CDP is opt-in and requires a browser you control. It does not bypass access
controls, and runtime-generated GPU buffers without a network URL are outside
its capture scope.

## Email and disposable-inbox sites

Disposable-inbox pages such as [temp-mail.org](https://temp-mail.org/en/) are
JavaScript shells: the mailbox address and message list render client-side,
the inbox is refreshed by polling a JSON endpoint, and each message downloads
as an `.eml`. GrabberAnything can archive that shape from a mailbox you are
authorized to use, without creating an address, logging in, or touching
access controls:

```bash
# Plan first: shows the API endpoints, message downloads, and body assets
ga discover https://your-authorized-inbox.test/ \
  --types email,data,texture,document,script,style --json

# Then download (mail/message are aliases for the email category)
ga grab https://your-authorized-inbox.test/ \
  --types email,data,texture,document \
  --out ./grabbed/my-inbox
```

Discovery handles this pattern end to end:

- import maps (`<script type="importmap">`) and module preloads are followed;
- `fetch(...)`, `axios`, `$.getJSON`, and XHR calls to inbox-style endpoints
  (`/api/inbox`, `/mail/${id}`, …) are recorded as JSON `data` assets, so the
  crawler parses the response and follows `download_url` / attachment fields;
- message HTML bodies embedded in that JSON are scanned for inline images and
  attachment links, and links inside downloaded `.eml` HTML parts are too;
- `<a download>` links and download/attachment/inbox-API paths are kept as assets
  even without a file extension, and the payload is sniffed into `email/`
  when it is really a message.

**Sessions and cookies.** Real temp-mail inboxes issue a mailbox session
cookie when the page loads and reject API/message requests that arrive
without it. GrabberAnything keeps a per-origin cookie jar for the whole run
(discovery through download), sends the referring page as `Referer`, and —
with `--cdp-url` — imports the target origin's cookies from your own browser
session. Without CDP you can pass your own session cookie explicitly, e.g.
`--header "Cookie: name=value"` copied from your browser for a mailbox you
created. Cookie/header values are never written to `manifest.json`. Still
unsupported by design: signing up or logging in for you on services without
a provider API, and POST-only polling endpoints without CDP (with CDP, your
browser makes those calls and the results are captured). Creating a mailbox
*at a configured provider through its public API* is supported — see below.

If the mailbox only exists after JavaScript runs in a browser you control,
use `--cdp-url` as described above; CDP captures of inbox API calls are
followed the same way, and its session cookies are imported automatically.
The same applies offline with `--har <file.har>` exported from your own
browser's DevTools Network tab. One live-verified caveat (temp-mail.org,
2026-12-31): from headless/datacenter browsers, Cloudflare serves a bot
challenge instead of the app, so captures contain only `/cdn-cgi/`
challenge infrastructure. GrabberAnything skips those URLs as non-content
assets and reports `bot_challenge_assets_skipped` — or, when nothing else
was reachable, `bot_challenge` ("app never reached"). It does not solve
challenges: capture from your own normal browser profile/session instead.

**No desktop? Capture on mobile instead.** DevTools/CDP need a desktop
browser, but a HAR can be recorded entirely on a phone: use an on-device
HTTPS capture app (e.g. Reqable on Android/iOS — follow its in-app
certificate/capture setup), open the site in your normal browser, generate
and open the inbox once, stop the capture, and export the session as HAR.
Then either upload the `.har` file to your AI/tooling environment for
`ga grab <url> --har <file.har>`, or run GrabberAnything on the phone itself
via Termux (`pkg install nodejs-lts git`, clone the repo, `npm install`).
One check before uploading (live-verified): if the exported HAR contains
only `CONNECT` entries and no `GET`/`POST` requests with paths, HTTPS
decryption was not active while recording — enable HTTPS capture in the app
(install/trust its CA certificate), reopen the site, and export again; a
usable HAR shows method+path rows in the recorder's own list while
capturing. GrabberAnything reports this case explicitly as
`har_connect_only` instead of an empty result. On Android the certificate
step is: Settings → search "certificate" → *Install a certificate* /
*CA certificate* (direct path on many phones: Security → Encryption &
credentials), select the recorder app's CA file (usually in Downloads),
name it, and confirm it appears under *User credentials*; then restart the
capture in Chrome (Chrome trusts user CAs; some apps do not). Still seeing
only `CONNECT` rows in the app's list (live-verified twice with Reqable)?
Decryption is a separate switch on top of capture: in the recorder app open
its HTTPS/certificate page (lock icon), turn **HTTPS decryption ON**, and
use the app's *own* certificate-install button from there — in Android's
install dialog pick the **CA certificate** type (not VPN/Wi-Fi). Then
self-test before visiting the real site: start capture, open
`https://example.com` in Chrome, and check the app's list — a `GET
example.com` row proves decryption works; only `CONNECT` rows (or a Chrome
certificate warning) means it is still off. Pages load normally either way
via tunnel passthrough, so the live list check is the only reliable signal.
Treat HAR files as private: they can contain session cookies/headers —
ingest, then delete if you wish. (A certificate you installed for capture
can be removed from system settings afterwards.)
Limits stay explicit: the tool never
signs up, solves challenges, or bypasses robots.txt,
authentication, or expiry — endpoints that expire or refuse the fetch appear
as limitations in the manifest, not empty successes. A runnable offline
demonstration with a local fixture inbox is in
[examples/temp-mail/](examples/temp-mail/README.md).

### Generate + receive a test mailbox (provider API)

Local temp-address generation (the pattern in
[universityofkalilinux/tempmail_generator](https://github.com/universityofkalilinux/tempmail_generator))
creates a random address and password and saves them as `address,password`
lines in `saved_emails.txt` — but by itself it **cannot receive mail**: its
default domains (`example.com`, `testmail.com`, `temp.org`) only receive mail
if you own those domains and their MX records. GrabberAnything reimplements
that generator pattern independently in JavaScript (the reference repository
has no license file, so no code was copied) and keeps the same credentials
file format, then pairs it with a provider that publishes an API for exactly
this — [mail.tm](https://api.mail.tm) by default — so addresses actually
receive mail:

```bash
# Local address + password only (saved_emails.txt, plaintext — keep private)
ga temp-mail generate
ga temp-mail generate --provider https://api.mail.tm   # address @ a real provider domain

# Create a provider mailbox, wait for mail, then save .eml + attachments + manifest.json
ga temp-mail inbox --create --watch-seconds 180 --out ./grabbed/temp-inbox

# Existing mailbox (password via flag or GRABBER_TEMP_PASSWORD env; never stored in the manifest)
ga temp-mail inbox --address you@mail.tm --password '...' --out ./grabbed/temp-inbox
```

Provider limits are the provider's terms, rate limits, and mailbox expiry.
The client honors `429` responses with bounded backoff (honoring
`Retry-After`) instead of failing immediately, and an empty provider domain
list (e.g. mail.tm currently returning zero domains) surfaces as a distinct
`provider_no_domains` error — a provider-side condition, not a config error.
Two honesty guarantees: a watch window that ends with no mail is reported as
a `watch_window_empty` limitation (never a silent "ok, 0 messages"), and if
the provider reports more messages than pagination/`maxMessages` fetched,
a `messages_truncated` limitation records the totals (`stats.providerTotalItems`,
`stats.truncated`). A zero-message grab *without* a watch window stays
successful but carries an `empty_result_ambiguous` entry in `unknowns`
(mail may simply not have arrived yet). Use `--hide-password` with
`ga temp-mail generate` (or `includePassword: false` on the MCP tool) to keep
the generated password out of terminal/logged output; credentials files are kept owner-only (`0600` on POSIX: created that way
and tightened on every append) — the plaintext format itself is unchanged,
so treat the file as private.
Use this for your own testing/privacy mailboxes — not to bypass another
service's sign-in, paywall, or bot controls.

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
| `--har <file.har>` | none | Ingest request URLs from a HAR 1.2 capture exported from your own browser (offline alternative to `--cdp-url`) |
| `--header <name: value>` | none | Extra request header, repeatable (e.g. your own session `Cookie: ...`) |

## Output and evidence

Files are written below a deterministic, sanitized host/category/path layout.
A URL hash prevents collisions. `manifest.json` contains:

- discovered assets and their sources;
- selected download results, output paths, sizes, and SHA-256 hashes;
- pages visited and coverage statistics;
- conversion facts, warnings, and limitations;
- a sanitized copy of the run options;
- an `ok`/`error` status consistent with the evidence envelope;
- an `evidenceId` (stable content reference for the run's facts) and
  `provenance` (tool version, Node version), following the evidence-record
  pattern integrated from [morluto/rea](https://github.com/morluto/rea) (MIT;
  see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)).

Verify any saved grab later with `ga report <grab-dir>` (or the
`audit_grab` MCP tool): it re-reads `manifest.json`, checks every recorded
file against disk (SHA-256 mismatches, missing files, and path escapes are
reported as integrity contradictions), and separates discovered from
selected, verified, unverified, and not-selected assets.
`ga analyze-js <url-or-file>` (or `analyze_javascript`) statically inventories
a JavaScript bundle — endpoints, routes, imports, source-map pointer —
without ever executing it.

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

- [morluto/rea](https://github.com/morluto/rea) (MIT) — structured evidence,
  explicit coverage limits, CLI/MCP tool contracts, and static artifact
  inspection. In v0.4.0 the following were integrated as original
  implementations in GrabberAnything's idiom (rea's native-binary/Android
  analyzers are out of scope here): stable `evidenceId` content references on
  results and manifests, manifest-first `ga report` integrity auditing
  (hashes, missing files, unknowns), static JavaScript analysis without
  execution (`ga analyze-js`), and recorded-capture import (`--har`). See
  [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
- [R4V3NSH4D0W/assets_grabber](https://github.com/R4V3NSH4D0W/assets_grabber) —
  deep HTML/CSS/JS extraction, recursive crawling, concurrent downloads, resume,
  dry-run, and organized output.
- [Khronos glTF 2.0 specification](https://registry.khronos.org/glTF/specs/2.0/glTF-2.0.html)
  — GLB chunks, buffers, buffer views, and padding.
- [Model Context Protocol tools specification](https://modelcontextprotocol.io/specification/2025-11-25/server/tools)
  — tool discovery and structured/error results.
- [Chrome DevTools Protocol Network domain](https://chromedevtools.github.io/devtools-protocol/1-2/Network/)
  — request lifecycle events used by optional browser capture.
- [temp-mail.org](https://temp-mail.org/en/) — the disposable-inbox page shape
  (polled JSON inbox, per-message `.eml` downloads) behind the `email` asset
  category and the [examples/temp-mail](examples/temp-mail/README.md) fixture.
  Reference study only; no code or assets were copied from it.
- [universityofkalilinux/tempmail_generator](https://github.com/universityofkalilinux/tempmail_generator)
  — local temp address/password generation and the `saved_emails.txt`
  credentials format reimplemented independently for `ga temp-mail`
  (that repository has no license file, so no code was copied; its domains
  alone cannot receive mail, hence the provider-API pairing).

## License

MIT. See [LICENSE](LICENSE) and [DISCLAIMER.md](DISCLAIMER.md).
