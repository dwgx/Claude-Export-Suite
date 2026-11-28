# Research & product decisions / 研究与设计取舍

Review date: 2026-11-28. These are design references, not evidence of a production Claude API contract.

## Open-source comparisons

- [pionxzh/chatgpt-exporter README](https://github.com/pionxzh/chatgpt-exporter/blob/master/README.md) (README blob 381ddbed69fb7fde83b25c2850533546e750215e): format choice, one-click installation, current/bulk export, multilingual entry points. Adopt familiar workflow; do not copy assets or code.
- [huhusmang/ChatGPT-Exporter README](https://github.com/huhusmang/ChatGPT-Exporter/blob/main/README.md) (blob b67c68fa80c97b82be6d8ebf342fe0602f6d286f): searchable selection, incremental records, floating entry, separate attachment/error reports. License provenance is not established here; use design ideas only. A successful conversation receipt must not imply successful attachment capture.
- [secondfry/claude-exporter README](https://github.com/secondfry/claude-exporter) (README blob b78d05e2113a112b6bb0684d063d0db17e551055): per-conversation update metadata, cache and export records, separate raw and current-branch views. Its README explicitly describes cache orphans and limitations. Use as design reference, not proof of our completeness.

## Literature and standards

- Wilkinson et al. (2016). The FAIR Guiding Principles for scientific data management and stewardship. Scientific Data, 3. https://doi.org/10.1038/sdata.2016.18. Scite returned relevant excerpts distinguishing machine-actionable metadata from content. Adopt explicit JSONL records, references, manifests and coverage; FAIR-inspired, not a formal FAIR certification.
- Wilkinson et al. (2019). Addendum. https://doi.org/10.1038/s41597-019-0009-6. The addendum updates the maintained FAIR URL; it does not invalidate the above distinction.
- Kranz, J., Kuebler-Wachendorff, S., & Syrmoudis, E. (2023). Data Portability. Business & Information Systems Engineering, 65, 597–607. https://doi.org/10.1007/s12599-023-00815-w. Scite excerpt supports user control and reuse as the design goal; this is not a legal determination about private APIs.
- Kleppmann et al. (2019), Local-first software, https://doi.org/10.1145/3359591.3359737: metadata located via Scite, but full text was not available there. Treat as further reading, not reviewed textual evidence.
- [RFC 8493 BagIt](https://www.rfc-editor.org/rfc/rfc8493.html): exact payload manifests and streamed integrity checking inspire our SHA256SUMS verifier. Our ZIP layout is not BagIt-compliant, and hashes are not authenticated signatures.
- [Official Claude data export](https://support.claude.com/en/articles/9450526-export-your-claude-data): independent official export route; uploaded original files are excluded according to the help article.
- [GitHub Pages publishing source](https://docs.github.com/en/pages/getting-started-with-github-pages/configuring-a-publishing-source-for-your-github-pages-site): custom Actions workflow and deployment environment; our template is inactive pending owner approval.

## Decisions and next experiments

Implemented: zero-observation bootstrap on reviewed Duet/Code catalogues, explicit linked-session traversal, bilingual UI, local manifest verification and pre-merge integrity checks. Keep active request scope narrow; no login/session credential extraction.

Next: a content-addressed, account/workspace-bound incremental ledger should store message revisions and separate attachment dispositions. It must not skip a conversation solely by timestamp, or claim persistence just because a download was requested. A portable receipt must be reconstructed from verified archive bytes, not copied from an untrusted completion flag. Test altered timestamps, deleted records, ID collisions, missing asset bodies, permission changes, partial stream and schema drift before shipping this feature.

中文结论：先把「来源真实、数据完整性、可读性、后续增量」分别核验。成熟导出器的目录筛选和增量账本值得借鉴，但没有真实账号身份和已保存字节证据时不做自动跳过。研究支持设计原则，不替代实际浏览器、接口与用户场景测试。


## v0.7 implementation boundary

The local receipt index implements verified raw-response comparison rather than speculative timestamp-based cloud skipping. Explicitly scoped identical bytes can be recognized across runs, while unbound Code/Duet and asset observations retain independent identities. Future work: canonical per-conversation revision and attachment inventories, individual record selection with dependency closure, robust cross-tab sealed-run lifecycle and safe raw cache reclamation, and true delta archives with offline verified prior-file merging. Preserve independent source evidence and user-controlled groups.
