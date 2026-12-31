# Third-party notices

GrabberAnything is MIT-licensed (see `LICENSE`). Subsystems adapted from
other open-source projects are listed here; their licenses are summarized,
with links to the full texts.

## morluto/rea — REA: Reverse Engineer Anything

- Source: https://github.com/morluto/rea
- License: MIT License, Copyright (c) 2026 morluto
- Integrated in v0.4.0 as original Node.js implementations inspired by
  rea's evidence workflows and JavaScript-application analysis concepts:
  - `src/core/evidence.js` — stable content-addressed `evidenceId` on every
    result envelope (rea's retained-evidence pattern).
  - `src/analysis/report.js` — `ga report` / `audit_grab`: manifest-first
    artifact inventory with SHA-256 integrity verification, reported
    contradictions, not-selected assets, and explicit unknowns.
  - `src/analysis/javascript.js` — `ga analyze-js` / `analyze_javascript`:
    static JavaScript analysis without execution (endpoints, routes,
    imports, source-map pointer), per rea's "analyze, don't execute" model.
  - `src/discovery/har.js` + HAR ingest in `src/core/crawler.js` — recorded
    browser captures as evidence input, mirroring rea's capture workflow.
  - Manifest records provenance (`tool`, `version`, Node version) and an
    `evidenceId`, following rea's provenance/parent-view discipline.
- Not included: rea's native-binary/Android/firmware analyzers, Ghidra/IDA
  bridges, Frida tooling, and its agent skill packs. Those targets are out
  of scope for a web-asset grabber, and no rea code was copied verbatim —
  the integrations above are fresh implementations in GrabberAnything's
  idiom against its own manifest/asset model.

## universityofkalilinux/tempmail_generator

Referenced in v0.3.0 for its `saved_emails.txt` credential-file convention
only. That project carries no license, so none of its code was copied; the
generator in `src/email/temp-mail.js` is an independent implementation.
