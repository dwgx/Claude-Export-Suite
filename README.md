# Claude Export Suite

A local-first userscript for archiving your Claude web history — Chat, cloud Code sessions, Duet, projects, artifacts and scheduled work.

**v0.8.0 · Public Preview · MIT**

[Releases](https://github.com/dwgx/Claude-Export-Suite/releases) · [Source on GitHub](https://github.com/dwgx/Claude-Export-Suite)

[简体中文](README.zh-CN.md) · [English guide](docs/USAGE.en.md) · [中文使用指南](docs/USAGE.zh-CN.md) · [Archive protocol](docs/PROTOCOL.md) · [Security](SECURITY.md) · [Changelog](CHANGELOG.md)

## Start here

1. Install Tampermonkey through your browser's supported installation workflow. Open the reviewed [userscript](dist/claude-export-suite.user.js), copy its complete source into a new Tampermonkey script, and save.
2. Open Claude. The small floating download icon opens the exporter. Click **开始页面采集** (enable observation for this tab) and refresh. Visit the product pages you want to archive. Select the appropriate product and workspace; collect the observed history, or collect the current supported conversation.
3. Select **ZIP** and download. Open the reading view or the AI records directly — Python is not required. For larger archives, export several batches and combine them offline.

The UI supports English and Chinese. An explicit Duet or Code collection can bootstrap from reviewed catalogue routes even when zero page responses were observed. Duet follows explicit linked Code events, not unrelated global session listings. The floating panel can be moved by dragging its header. Right-click the header to reset its position. Advanced settings, request budgets, and historical batches are separate from the primary actions.

Open **Dashboard** inside the floating panel for archive overview, library, settings and aggregate diagnostics. Choose derived ZIP contents, safe pacing, or verify and package several old native ZIPs without a network read. See the English usage guide.

## Formats

| Format | Contents |
| --- | --- |
| ZIP (recommended) | Original capture, coverage, SHA-256 manifest, and optional Markdown, JSONL and verified available asset files |
| Markdown | Literal reading view of observed response records; not an original backup |
| JSONL | Machine-readable response and item records, source pointers, omission report |
| JSON | Original capture envelope with Base64-encoded observed response bytes and evidence |

No third-party service or API key is needed. The script runs only on Claude's web origin, with no external runtime dependencies. It does not send messages, execute tasks, delete conversations, modify schedules or upload archives.

## Coverage is evidence, not a promise

| Product | Implemented collection surface | Current acceptance |
| --- | --- | --- |
| Chat | Conversation trees, sibling messages, unknown blocks | Synthetic fixtures |
| Cloud Code | Session listings and observed paginated event streams | Synthetic fixtures |
| Duet | Observed channels, tasks, messages and linked sessions | Synthetic fixtures |
| Projects | Observed catalogs, details, documents and files | Synthetic fixtures |
| Artifacts / Design | Observed objects and supported same-origin assets | Synthetic fixtures |
| Scheduled | Observed triggers and run references | Synthetic fixtures |

The current version does not establish full coverage of any real account. It retains observed raw bodies, preserves variants, reports omissions, and never upgrades account completeness to complete. Deleted, inaccessible, server-only and unsupported data remain outside the guarantee.

## Build and verify

Node.js 22+ and Python 3.12+. No package installation required.

    python -B tools/build.py
    node --test tests/test_core.cjs tests/test_collector.cjs tests/test_views.cjs tests/test_catalog.cjs tests/test_dashboard.cjs
    python -B -m unittest discover -s tests -p "test*archive.py" -v
    python -B tools/check_release.py --source
    python -B tools/build_site.py
    python -B tools/package_release.py

The synthetic test service is separate from the userscript:

    python -B -u fixtures/server.py --port 8769

Open its loopback address only for development. It does not access a real Claude account. See [testing](docs/TESTING.md) for acceptance tiers.

For larger or multi-batch archives, use the optional offline importer:

    python archive.py batch1.zip batch2.zip --verify
    python archive.py batch1.zip batch2.zip --output combined-archive.zip
    python archive.py combined-archive.zip --verify

The output must not already exist. The importer does not contact the network.

## Privacy and release status

Observation is off on first use and is enabled per tab. Explicit collection buttons initiate bounded authorized reads. Local history can survive a refresh and can include data from an earlier account; verify the selected workspace and batches yourself. Raw files may contain sensitive content. ZIPs are not encrypted.

Do not upload your private archives, browser profiles, HAR files, logs or screenshots to any public repository or issue.

This project is an independent utility, not affiliated with Anthropic. Claude is a trademark of Anthropic. Original implementation under the [MIT License](LICENSE). [Research and attribution](THIRD_PARTY_NOTICES.md).


[Research and trade-offs](docs/RESEARCH.md) · [Release preparation](docs/RELEASING.md). The strict ZIP verifier checks exact member hashes, not account completeness or authenticated origin. Legacy archives without manifests may be imported but cannot pass strict verification.