# Research and attribution

The shipped runtime has no npm, pip, CDN or vendored third-party dependencies. Its collector, queue and archive implementation were developed independently. The following primary sources informed behavior, endpoint evidence and failure-case review; the source snapshots used for research are **not included** in this repository.

| Project | Reviewed revision | Reused knowledge and license handling |
|---|---|---|
| [pionxzh/chatgpt-exporter](https://github.com/pionxzh/chatgpt-exporter) | `8d142c797d700d9689181661b23f6c40ca0d2c76` | v2.40.0; MIT LICENSE reviewed. Formats, pagination, UI and download design reference; no vendored code. |
| [huhusmang/ChatGPT-Exporter](https://github.com/huhusmang/ChatGPT-Exporter) | `c82dbb72dff97d8f13e48f77190af53577d5a400` | Universal / Markdown Support 1.6.0. Header / package MIT labels and README usage wording do not establish a clean redistribution chain; design reference only, no copied code. |
| [secondfry/claude-exporter](https://github.com/secondfry/claude-exporter) | `cf8f7b4a376d7bd78f3a10c7f6ad2e8aaf29f00f` | v1.23.0; MIT. Existing organization / conversation tree GET behavior is a source for narrow endpoint templates; no vendored code. |
| [ponceto/claude-ai-exporter](https://github.com/ponceto/claude-ai-exporter) | Research snapshot beginning `1143118c` | GPL-2.0-or-later reference. Data/export limitations informed review; GPL code is not incorporated into this MIT implementation. |

Research observations are tied to these snapshots, not a claim about every version of those projects. Star counts change and are not a correctness or safety guarantee.

Specific design lessons encoded in this suite include separating conversation success from asset success, advancing offset from actual returned items only when pagination evidence permits it, respecting rather than shortening Retry-After, retaining immutable original response bodies, and preserving all observed message branches and changed payload versions.

Native browser API behavior is based on platform specifications, including [WHATWG XMLHttpRequest](https://xhr.spec.whatwg.org/) and [Fetch](https://fetch.spec.whatwg.org/). Claude's product surface and private API routes may change; observed routes are recorded as evidence, not an official API stability promise.

Claude names and trademarks belong to Anthropic. This independent utility does not include official logos, fonts or proprietary interface assets.

Additional design review: the public ChatGPT Exporter READMEs describe format selection and batch selection; the Universal exporter also describes a draggable entry point and separate progress feedback. The v0.5 floating control, explicit multi-batch selection, and format picker are independent implementations of these interaction patterns. No third-party code, logo, icon asset or private screenshot is vendored. GitHub Pages documentation informs the inactive deployment example only.
