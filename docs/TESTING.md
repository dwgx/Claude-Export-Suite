# Verification guide

The evidence tiers below are independent. A lower tier does not imply a higher one has passed.

| Tier | Evidence | Limits |
|---|---|---|
| Pure policy / queue tests | Real core functions with deterministic transport and storage fixtures | Does not verify Claude's current API |
| Collector VM tests | Built userscript, fetch / XHR / IndexedDB harness, failures and UI controls | Browser semantics are modeled |
| Offline archive tests | Actual JSON / HAR / ZIP files, archive members and SHA checks | Input coverage remains unknown |
| Local real browser fixture | Windows Edge fetch, IndexedDB, controls and downloads against a loopback synthetic service | Origin and data are synthetic |
| Real account sampling | Installation and each product's actual responses, pagination and downloaded assets | **Not completed for this preview** |
| Public release | Reviewed source-only tree, license, build and explicit publication | **Not published** |

## Required automated gate

```sh
python -B tools/build.py
node --check dist/claude-export-suite.user.js
node --test tests/test_core.cjs tests/test_collector.cjs tests/test_views.cjs
python -B -m unittest discover -s tests -p 'test*archive.py' -v
python -B tools/check_release.py
```

Record the exact bundle hash with results. If source changes after a pass, rebuild and rerun the affected gate. A GitHub Actions workflow is included for future use; its existence is not a completed GitHub CI run.

## Meaningful failure scenarios

- Raw persistence / checkpoint failures must not trigger the next GET.
- 401 / 403 preserve the queue; 429 / 503 preserve the full waiting deadline.
- Network errors and cancellations consume their reserved attempt budget.
- Empty cursor pages continue; cursor loops and contradictory pagination become gaps.
- Product, organization, safe-query and asset selections apply after resume too.
- Tampered checkpoint completion must not override actual saved response pagination.
- Sibling messages, missing IDs, unknown blocks, changed same-ID payloads and long Unicode survive.
- Asset HTTP errors, JSON metadata, preview-only links, missing bodies and incorrect hashes never become successful original files.
- XHR reuse, UTF-16 boundaries, concurrent budgets, transaction rollback, unfinished streams and historical batch selection stay covered.
- Malformed ZIP paths, duplicate capture references, body size limits and output overwrite are rejected.

## Real browser fixture procedure

1. Start `fixtures/server.py` and open its loopback page in a normal browser.
2. Expand **Claude Export**, click **开始页面采集**, then **加载六类样本**. Set a small budget in advanced settings and click **收集历史**.
3. Check that the budget pauses with a remaining queue. Raise the budget and **恢复所选批次断点**. Capture and inspect this actual state transition.
4. Run **检查本机采集结果** and **运行失败与恢复验收**; review every PASS / FAIL.
5. Download ZIP, Markdown, JSON and JSONL using their actual buttons. Test explicit multi-batch selection. Independently inspect ZIP integrity, member hashes, asset bytes and view coverage.
6. For cross-language import of a loopback capture, create an explicitly labeled *synthetic normalization* input replacing only the known fixture origin with the production origin. Keep the original input hash and do not modify raw response bytes. This test adapter is never for real captures.

## Real account acceptance still required

Manually install the reviewed script through the browser's supported workflow. Sample Chat with alternate branches, a tool-heavy cloud Code session, an older Duet thread, a Task with history, an enabled and disabled schedule, project docs / files, and an artifact with an actual download. Reconcile discovered IDs with visible catalogs, prove each pagination terminal, and compare saved assets to their visible download. Test multiple organizations separately where applicable.

If schema or access differs, retain the raw response and mark the missing adapter. A stopped account session or inaccessible original stays a reported limitation; it is not bypassed. Public publication is a later explicit action after source / fixture / private-data review.


## v0.6 regression extensions

Zero-observation Duet bootstrap, related Code session filtering, English controls, manifest exact-member verification, same-length corruption, legacy manifest absence and path collisions are explicit cases. Before release, additionally verify the portable and source ZIPs, bilingual site links, and actual account coverage.

## v0.7 tests

Run node --test tests/test_core.cjs tests/test_collector.cjs tests/test_views.cjs tests/test_catalog.cjs. New tests cover native ZIP/member/body validation, same-length corruption, exact scoped equivalence, foreign/unbound/asset separation, mixed scope rejection, bounded suggestions, explicit multi-product routes and missing product reporting. Browser harness checks pre-collection workspace identification, actual backup-file selection, index-only cleanup, and the custom product controls. Real-account all-product acceptance is still distinct.


## v0.8 regression extension

Add tests/test_dashboard.cjs to the Node test invocation. Test compact/dashboard tab selection preservation, per-product counters, aggregate diagnostics redaction, safe pacing, raw-only and AI-only outputs, byte-identical archive-set packaging, corrupt/oversized inputs, independent nested verification and import, and a forged-but-self-consistent transport manifest with inconsistent raw bytes. Synthetic browser checks remain separate from actual Claude account acceptance. Do not publish a complete-history claim from these tests.
