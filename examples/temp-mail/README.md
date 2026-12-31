# Example: grabbing a temp-mail style disposable inbox

A disposable-inbox page (the layout popularized by
[temp-mail.org](https://temp-mail.org/en/)) is mostly a JavaScript shell:
the address and message list are rendered client-side, the inbox is polled
from a JSON endpoint, and each message can be downloaded as an `.eml` file.
GrabberAnything handles that shape without a browser by default — and with
[CDP capture](../../README.md#browser-rendered-and-webgl-sites) when the
mailbox only exists inside your own logged-in browser session.

This folder contains a self-contained local fixture
([`fixture-server.mjs`](fixture-server.mjs)) that mimics that structure so
the flow can be tried offline. It is a mock written for this repository; it
is not affiliated with temp-mail.org and contains no data from it.

## Run the fixture and grab it

```bash
# terminal 1: serve the fixture inbox (no dependencies)
node examples/temp-mail/fixture-server.mjs

# terminal 2: plan first, then download
node src/cli.js discover http://127.0.0.1:8765/ \
  --types email,data,texture,document,script,style --json

node src/cli.js grab http://127.0.0.1:8765/ \
  --types email,data,texture,document,script,style \
  --out ./grabbed/fixture-inbox
```

`ga` works instead of `node src/cli.js` once the package is linked
(`npm link`). The type aliases `mail` and `message` also select the
`email` category.

What discovery follows on this page:

| Page feature | How it is found |
| --- | --- |
| Stylesheet + CSS background image | `<link>` extraction, then deep CSS parsing |
| Module script and import-map entry | `<script src>`, `type="importmap"` values |
| Polled inbox JSON (`/api/inbox`, `/api/mail/${id}` prefix) | `fetch(...)` / template-literal extraction in JS; recorded as `data`/`json` so the response is parsed |
| Mailbox session cookie | `GET /` sets `mailbox=fixture-session`; the API and `.eml` download return **401** without it. GrabberAnything's per-origin cookie jar carries it from the homepage through discovery and download, exactly like a browser session |
| Message download (`/mail/welcome.eml`) | `<a download>` link, the JSON `download_url` field, and the `attachments[].url` field |
| Images/links inside the message HTML body | HTML extraction over the JSON `html` field |
| Links inside the `.eml` HTML part | Text parsing of the downloaded message |

Downloads land in a deterministic host/category layout, for example:

```text
grabbed/fixture-inbox/
  manifest.json
  127.0.0.1/email/mail/welcome-<hash>.eml
  127.0.0.1/data/api/inbox-<hash>.json
  127.0.0.1/texture/img/logo-<hash>.png
```

Extensionless message downloads are sniffed (RFC 822 headers / `From_` mbox
line / `message/rfc822` MIME type), so a message served from
`/mail/download/42` still separates into `email/*.eml` instead of a generic
`.bin`. Messages are archived byte-for-byte; they are never converted to
GLB, and `manifest.json` records each file's SHA-256.

## Receiving real mail (provider API)

Generating an address locally (the pattern in
[universityofkalilinux/tempmail_generator](https://github.com/universityofkalilinux/tempmail_generator),
whose `saved_emails.txt` format GrabberAnything now reads/writes too) does
not by itself receive mail — its default domains cannot deliver unless you
own them. For real reception use a provider with a public API (mail.tm by
default):

```bash
ga temp-mail generate --provider https://api.mail.tm   # address + password -> saved_emails.txt
ga temp-mail inbox --create --watch-seconds 180 --out ./grabbed/temp-inbox
```

The second command creates the mailbox at the provider, prints its address,
polls for mail, and saves each message as `.eml` (plus attachments) with a
manifest that never contains the password or token. Credentials files are
plaintext — keep them private, and follow the provider's terms/rate limits.

## Applying this to a real disposable-mail site

Only grab pages and endpoints you are authorized to archive — for a
disposable inbox that means your own temporary mailbox/session, and always
within the site's terms and robots.txt unless you have explicit permission
to do otherwise.

- Start with `discover` (or `--dry-run`) and read `limitations` before
  downloading anything.
- If the inbox contents only appear after JavaScript runs in your browser,
  capture your own session with `--cdp-url` (see the README's CDP section);
  the target origin's cookies are imported automatically so captured API
  and message URLs can be downloaded. Alternatively pass your own session
  cookie explicitly: `--header "Cookie: mailbox=..."` (value from your own
  browser's devtools for the mailbox you created).
  GrabberAnything does not create disposable addresses, log in, solve
  challenges, or bypass access controls, and it will not fetch endpoints
  blocked by robots.txt or your `--include`/`--exclude` policy.
- Disposable addresses and their message URLs expire. Download promptly,
  and expect extensionless API URLs with query tokens to stop working
  after expiry; the manifest keeps the URL, hash, and source evidence of
  what was actually fetched.
- Message content is untrusted input — treat downloaded mail like any
  other fetched HTML: inspect it, do not execute scripts or follow
  instructions embedded in it.
