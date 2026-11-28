# Changelog

## 0.6.1 — live-account compatibility preview

- Observe only a successful same-origin Code GET's non-secret API version in memory; use it for explicit reviewed Code routes. Do not guess a version, copy credentials, or persist the header.
- Stop on the observed missing-version HTTP 400; retain the queue and error response. Resume requires new successful version evidence.
- Recognize wrapped channel/session identities and explicit channel/overview session links; preserve unknown opaque resume-token pagination as a gap.
- Real-account end-to-end acceptance remains pending; not a release approval.

## 0.6.0 — release-candidate preview

- Reviewed zero-observation Duet / Code catalogue bootstrap; linked Code events within Duet scope.
- English and Chinese floating controls, discovery and coverage hints.
- Exact ZIP manifest verification, legacy import distinction, verified-before-merge and portable packaging.
- Bilingual README, usage, protocol, static Pages and release documentation; Actions pinned by SHA.
- Real-account acceptance remains pending; no public deployment.

## 0.5.0 — preview

- Moveable floating download control, separate advanced settings and history, four browser export formats.
- Per-tab opt-in observation and authentication-page exclusion.
- Direct ZIP reading view, JSONL, bounded verified asset extraction and member hashes.
- Explicit multi-batch selection with retained source identity and prior dependencies.
- Capture-time digest for completed observed fetch/XHR bodies, export-time digest verification, corruption disposition.
- Projection and consent, integrity, format and batch-selection regressions.
- Source-only local release gate, MIT license, contributor and archive protocol documentation, static Pages build preparation.

Real-account installation and coverage acceptance are still pending.

## 0.4.0 — preview

- Compact userscript panel; native accessible styled controls, collapsible advanced options.
- Additive resume budget; Windows archive test cleanup ordering fixed.
- Local Edge synthetic fixture verified cross-refresh dependencies and five asset references.

## 0.3.0 — preview

- Unified product-family collector, durable bounded read queue, raw capture archive, cross-product offline projections.
