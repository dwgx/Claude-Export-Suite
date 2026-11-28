# User guide — English

## Install

Install Tampermonkey from its official website or your browser store. Review dist/claude-export-suite.user.js; use the supported .user.js installation flow, or copy the full source into a new Tampermonkey script and save. Do not disable browser security protections.

Open Claude. The small floating download button opens the actual exporter. Drag its header to move it; right-click to reset. The language switch changes Chinese/English labels in place. Detailed diagnostics may retain their original language.

## Collect and export

Choose the product and workspace. On first use, observation is off. Enable it and refresh to observe initial page requests, or explicitly start collection. If no response has been observed, a reviewed Duet channel or cloud Code catalogue can be used on its own product page. Chat can start from the organization directory. Other products require observed sources. These routes are not an official API contract.

Collect history reads an authorized, bounded queue. Current conversation is for supported Chat and Code URLs. Duet's visible thread may not be identifiable from its URL; use Collect history instead. A Duet job follows explicit linked session events, not an unrelated global Code catalogue.

ZIP is recommended. It includes raw capture.json, coverage.json, readable/transcript.md, records.jsonl, view-coverage.json, asset-index.json, available verified file bytes, and SHA256SUMS. Markdown and JSONL alone are derived views, not complete backups.

Use History & resume to select a prior batch; confirm the workspace. Multiple local batches may be explicitly combined, up to 40 subject to the size guard. Selecting several batches does not assert that their accounts match.

## Limits and continuation

Advanced settings: 50, 200, 1,000 or custom request attempts (1–5,000). Resume adds the round allowance, up to 5,000 cumulative attempts per job. Pause safely, export saved data, then resume where supported. 401/403 stop; 429/503 respect server Retry-After. No bypass or automatic account-wide collection.

Per response: 32 MiB; per batch: 64 MiB response and 8 MiB DOM; selected raw export preflight: 96 MiB. Reading views are bounded to 16 MiB / 20,000 records; direct assets to 24 MiB and 2,000 files. Save large histories in separate batches.

## Verify and combine offline (optional)

Python 3.12+ with no third-party packages:

    python archive.py first.zip second.zip --verify
    python archive.py first.zip second.zip --output combined.zip
    python archive.py combined.zip --verify

Verification checks the exact SHA256SUMS member set and each member's bytes without extraction. It cannot authenticate Anthropic or prove account completeness. Old unmanifested captures can be imported but cannot pass the strict verifier. Preserve original inputs; a combined archive is a new derived archive, not a browser checkpoint.

## Troubleshooting

- No floating button: check installation, supported origin and script enablement; refresh normally.
- Zero requests: enable observation and refresh; on Duet or Code, try the explicit reviewed catalogue collection. The screenshot alone cannot establish capture success.
- No workspace: check the organization selector. Never combine uncertain account identities silently.
- Partial or denied reads: inspect coverage, retained issues and request receipts. Stop on access failure. Do not try to bypass access control or rate limits.
- Want account-provided data? Claude Settings > Privacy > Export data is an independent official backup path. It does not include original uploaded files per the help article.

Archives are private, unencrypted, and may contain sensitive or hostile content. Never upload them automatically. All live-account coverage remains unverified until a real product-by-product acceptance is performed.


### Live version compatibility (0.6.1)

Only the exact non-secret anthropic-version date is observed in memory after a successful same-origin Code GET while observation is enabled. No other header value is collected or replayed. If the server reports the required version missing, the queue stops; enable observation and refresh before resuming. Conflicting observed versions stop active reads. The opaque resume_token in session responses is preserved but its continuation contract is not inferred. Actual account coverage remains unverified.


## v0.7 Local archive manager

Current workspace evidence is displayed as successful observed responses arrive; full history collection is not required. With observation disabled or no usable evidence, explicitly choose Identify workspace to read only the organization directory. Multiple workspaces require a user choice. Historical batches never establish current account identity.

Choose multiple products for an explicit fresh collection of reviewed Chat, cloud Code and Duet catalogue roots plus applicable observed sources. Missing product entry points are reported rather than invented.

Local library filters by product, session ID, date and response backup state. Selections are whole batches, not individually sliced conversations; mixed batches retain all their sources. Suggestions are bounded to 40 runs and an approximate 88 MiB raw budget, with the existing 96 MiB export preflight and dependency checks still authoritative. Other workspaces are excluded; unbound history requires explicit opt-in.

Select an actual previously downloaded native STORE ZIP to verify the member set, member SHA-256 values, and each raw response body. The shared local receipt index stores fingerprints only, not conversation bodies. Equal response bytes across runs are recognized only with explicit matching workspace, canonical URL, status, and digest; assets, incomplete and unbound records remain independently attributed. A prior verification is not a guarantee that the file still exists. Response-change suggestions do not cover every DOM or task-metadata change, and never skip a fresh cloud read or authorize raw deletion.

Old/new archive files can be verified and merged offline with archive.py. Browser verification supports the native uncompressed ZIP envelope; unsupported legacy formats remain separate. Per-conversation slicing, cross-account cloud revision skipping and raw cache reclamation are not implemented. Cache management displays an estimate and protects dependencies; the two-click clear action removes only the auxiliary receipt index. Timing separates read/persistence and wait, keeping existing bounded pacing and rate-limit handling.


## v0.8 Floating Dashboard

Use Dashboard in the floating panel for a wider, in-page workspace; return to Compact mode without losing selection. Overview shows a local-index snapshot, response counts, estimated storage, observed products and selected dependencies. Refresh library is local-only. Product response counts follow endpoint classification; batch tags can overlap.

Settings: choose 1 / 2 / 5 second request pacing for new jobs (never shorten server backoff; resumed jobs retain their original pacing). Select Markdown, JSONL and standalone asset files for ZIP, or choose the full / raw-only preset. Raw capture, coverage, asset index and member hashes remain mandatory. Omitted-by-choice reading views are recorded separately from failed collection.

Diagnostics groups HTTP statuses, controlled issue codes and asset dispositions for the active or selected job. The downloadable aggregate diagnostic JSON excludes raw messages, URLs, identities, filenames and original error text. Review before sharing; it is not account completeness evidence.

Library → Combine prior ZIPs: select 2–8 native uncompressed backup ZIPs, up to 128 MiB total. Each is independently verified and retained byte-for-byte under sources/, with archive-set.json and an outer SHA256SUMS. No account merge, cache import, network read or automatic deletion. Nested sets are rejected. Use offline archive.py for larger sets and canonical multi-source processing:

    python archive.py archive-set.zip --verify
    python archive.py archive-set.zip --output combined.zip
    python archive.py combined.zip --verify

A set is an immutable source container, not a browser checkpoint or complete account archive.
