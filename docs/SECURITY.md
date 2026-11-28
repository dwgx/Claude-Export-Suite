# Safety model and limits

This document describes implemented boundaries. It is not a guarantee of absolute safety, a penetration-test report, or an account-wide completeness certificate.

## Trust and network

The production userscript runs inside the Claude page and uses the existing authorized browser session. It does not extract Cookie / Authorization values, collect request bodies, create API keys, or change permissions. Authorized same-origin fetch still causes the browser to send its own session cookies as usual.

Explicit reads use a strict content route and query allowlist, GET only, same origin, no redirects, no referrer and no external upload. Authentication, credentials, telemetry, settings, membership, share, execution and mutation paths are excluded. Unknown response links are data, never executable instructions. Resource bodies are not evaluated or inserted as HTML.

The page itself, its scripts, the installed userscript manager and browser extensions remain part of the trust environment. An already compromised browser or same-origin page can read or alter IndexedDB; local hashes are corruption checks, not cryptographic attestations from Anthropic. Observing page fetch / XHR cannot recover requests that occurred before installation or responses unavailable to the page.

## Durable reads

Each GET reserves its request budget before dispatch. Response bytes are persisted before a success receipt can advance the queue. Failed / cancelled / incomplete requests remain visible. Checkpoint failure stops further reads. Resume rejects missing or mismatching saved captures, different organization scope, invalid products / options, inconsistent chains and unsupported URLs. Accepted receipts are recomputed from saved JSON, including next-page evidence.

Page budgets, chunk budgets, depth and frontier limits are deliberate stopping conditions. An empty page with a valid next cursor continues; repeated cursors, contradictory totals and missing pagination metadata produce explicit issues. No code path upgrades the whole account to `complete`.

Assets have separate disposition and raw byte references. Only a successful persisted binary response with matching identity, size and hash can be `downloaded` / `included`. JSON or HTML metadata cannot be a successful file. Preview bytes stay marked as a preview; matching hashes do not establish originality.

## Private content

Response bodies and DOM snapshots may contain secrets that a user or model wrote in a conversation. The tool does not provide universal content redaction. ZIPs are not encrypted and are private by default. A metadata filter omitting transport credentials does not make conversation text public-safe.

The offline importer avoids input-derived archive paths, rejects ZIP path ambiguity and duplicate members, limits expansion, never overwrites an existing output, and does not execute extracted content or contact URLs. Markdown is a derived view with dynamic code fences. Unknown objects and changed payloads remain in raw content.

## Local synthetic fixture

`fixtures/server.py` is a separate synthetic service bound to `127.0.0.1`. It has no proxy, requests library or remote fetch operation; non-GET methods return 405. Its browser page uses a same-origin CSP. A fixed test transform changes the production origin and HTTPS-only predicate to the exact loopback origin. This transform is not shipped as a configurable production option.

Passing fixture tests proves behavior for those scenarios. It does not authorize bypassing browser restrictions, installing extensions through another route, accessing another account or publishing captured material.

## Reporting problems

There is no public issue tracker or security mailbox yet. Before sharing a report, reduce it to synthetic data and include the version, observed behavior and minimal reproduction. Do not attach private conversation exports, credentials or unredacted HAR files to a public issue.

## v0.5 observation and export

First-use passive observation is off. Opt-in is stored in sessionStorage for the tab, not a verified account identity. Explicit collection is independently user-started. Login pages do not mount the collector; observation is stopped on recognized authentication paths. A same-tab account change without a recognized login route may not be detectable: pause observation before switching accounts and select historical batches explicitly. Export recomputes saved-body digests, reports mismatches, and never promotes corrupted assets. Browser Markdown renders observed text as literal indented blocks; JSONL and assets remain private untrusted data. No archive is encrypted.


## v0.6 integrity and discovery

Explicit collection may start at reviewed catalogue paths on Duet or Code; no network reads are initiated on mount. Linked sessions are followed only as part of selected product discovery. ZIP verification checks the exact file set and hashes but is not a signature. A malicious party that changes data and recomputes all hashes can still produce a valid package; keep trusted copies and verify provenance separately.

### Live version compatibility (0.6.1)

Only the exact non-secret anthropic-version date is observed in memory after a successful same-origin Code GET while observation is enabled. No other header value is collected or replayed. If the server reports the required version missing, the queue stops; enable observation and refresh before resuming. Conflicting observed versions stop active reads. The opaque resume_token in session responses is preserved but its continuation contract is not inferred. Actual account coverage remains unverified.


## v0.7 local index boundaries

Workspace discovery uses successful current-run scoped responses or a user-started organization-directory GET. Historical workspace hints are not promoted to current account identity. Explicit multi-product selection uses reviewed roots plus current observations. Backup index metadata is origin-local and bounded, and can be changed by same-origin code; it is never authoritative for cloud reads, raw deletion or access control. Import verifies a user-selected native ZIP without extraction, network access or execution. Raw cache reclamation remains disabled pending verified complete backup and cross-tab writer/dependency proof.


## v0.8 dashboard and archive-set boundary

The expanded floating UI does not grant new origin permissions. Dashboard metrics are metadata-only local snapshots; diagnostic JSON is built from allowlisted status categories and numeric counts. Preferences contain only pacing and derived-format booleans. Selected files are explicit, bounded, verified native ZIPs; the collection preserves original ZIP bytes and identities, never writes them into browser cache or uploads them. Offline archive-set verification checks nested manifests and body hashes. No raw-cache reclamation or timestamp-only cloud skipping has been enabled.
