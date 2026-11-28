# 离线归档器接口与验收边界

`archive.py` 是仅使用 Python 标准库的离线归档器。它读取已经取得的 Claude 响应 / DOM / 资产和元数据，生成可校验 ZIP；没有网络请求、任务操作或脚本执行。接口在本轮兼容旧 Duet 包，并扩展为 Claude 统一归档。

## 用法

```sh
python archive.py capture.json --output new-archive.zip
python archive.py first-capture.zip second-capture.json input.har --output merged-archive.zip
python -m unittest discover -s tests -p 'test*archive.py' -v
```

输出必须是不存在的新路径，不能覆盖输入或已有 ZIP。构建失败时只清除本次新建的未完成 ZIP。输入 ZIP 不解压到文件系统，要求恰有一个 `capture.json`；重复成员名、路径穿越、歧义路径、加密成员与超额大小会被拒绝。

当前输入单文件 / `capture.json` 上限 512 MiB，输入 ZIP 最多 2,048 个成员，总声明展开大小最多 1 GiB。这些是离线导入上限，不是浏览器采集器的单响应 / 批次限额。

## 输入格式

支持 `dwgx-duet-capture` version 1、`claude-export-suite-capture` version 1，以及 HAR。新格式结构如下，ID 均为合成示例：

```json
{
  "format": "claude-export-suite-capture",
  "version": 1,
  "captures": [{
    "id": "capture_fixture",
    "url": "https://claude.ai/v1/code/sessions/session_fixture/events",
    "method": "GET",
    "status": 200,
    "capture_kind": "fetch",
    "product": "cloud_sessions",
    "page_url": "https://claude.ai/code/session_fixture",
    "content_type": "application/json",
    "complete": true,
    "body_encoding": "base64",
    "body_base64": "e30="
  }],
  "dom_snapshots": [],
  "assets": [],
  "jobs": [],
  "provenance": {"source": "synthetic fixture"},
  "issues": []
}
```

旧 DOM schema 仍接受，新增页面范围包括 `/new`、`/chat/<id>`、`/code/<id>`、`/duet`、`/cowork/projects`、`/artifacts`、`/scheduled-task` 及明确允许的子路径。DOM 单独归档，既不冒充 API 消息，也不用 list setsize 推断服务端总数。

`captures[].product` 使用 `legacy_chat / cloud_sessions / duet / projects / artifacts / scheduled / unknown`。它是输入的归属提示，会标记 `capture_product_hint_unverified`。缺省时使用页面来源或 URL 内容族；`/v1/code/sessions` 的缺省技术分类为 cloud_sessions，并注明它是共享 API 族，不能证明 UI 产品身份。`session_`、`cse_`、UUID、连字符等 native ID 一律原样保留，不凭前缀转换归属。

`capture.page_url`、`capture.provenance`、`job_id`、`run_id` 作为来源元数据保存。顶层 `jobs` 保存在 `jobs.jsonl`；顶层 provenance、coverage、limits、导出时间、批次和 page_url 等保存在 `provenance.json`，均标明 `unverified_input_metadata`。输入声称 completed / complete 不会提升计算后的完整性。

元数据中的 headers、cookies、request body / postData 和凭据字段会被省略，URL 敏感查询值会脱敏。响应正文、实体 payload 和 DOM 属于原始内容，**不会进行通用脱敏**，不能把归档当成可直接公开的数据。

## 同源内容范围

仅接受 `https://claude.ai`，端口为缺省或 443；拒绝用户信息、异常端口、编码路径结构、反斜杠、点路径和重复斜杠。

内容族允许范围：

- `/api/organizations` 目录本身。
- `/api/organizations/<id>/chat_conversations`、`chat_conversations_v2`、`projects`、`projects_v2`、`user_artifacts` 及内容详情。
- `/api/frame/frames`、`folders`、`artifacts` 及内容详情。
- `/v1/code/sessions`、`aibo`、`channels`、`channel-groups`、`triggers`、`webhook-triggers` 及内容详情。
- `/v1/design/projects` 及内容详情，以及精确的 `/v1/design/org/received-projects`。

auth、credentials、secrets、mark_read、share、composer_notices、sync、track、telemetry、marketplaces、design-system-migration 等路径段被排除；`/v1/design/me`、`/api/frame/track` 和根 `/org/received-projects` 不在允许范围。白名单只决定已提供响应能否导入；它不是调用这些接口、修改数据或扩大权限的授权。

不在范围内的 capture / asset 不保存其 URL 和正文，保留排除原因。HAR 的 headers、cookies、request postData 也不导入。

## 资产契约

每条资产基础元数据：

```text
id, source_url, source_capture_id?, name, bytes, sha256,
disposition, original_verified:false
```

`source_url` 必须满足相同的 HTTPS 同源内容白名单。所有 ZIP 文件名由归档器生成，输入 name / id 不参与归档路径构造。`source_capture_id` 表示发现资产引用的父响应，不是资产内容本身；若该父响应存在，可据其 product 记录归属。

资产内容支持二选一：

1. **内联 `body_base64`**：解码后计算实际 bytes / SHA-256，与声明逐项比对。
2. **`body_capture_id`**：指向本输入中的唯一 capture；该 capture 必须 `capture_kind: "asset"`，有保存字节，且 URL 与 `source_url` 精确相同。直接复用它的 `raw_path`，不再复制资产正文。只有该响应 complete 为 true、HTTP 2xx、长度和 SHA 匹配才计为已验证资产。

同时提供两种正文、断链、重复 capture ID、错误 capture kind / URL 均明确记 issue。只有输入 `disposition: downloaded` 才会进入资产字节验证；仅声明成功而没有实际 bytes 仍不能计为已下载。`reference_only`、`metadata_only`、`unsupported…`、`download_failed`、`cancelled`、`pending` 等状态即使附带正文指针和正确 SHA 也不升级，保留原 ledger 状态及已经保存的 raw capture。

输出 `assets.jsonl` 将 `source_disposition` 与实际判定后的 `disposition` 分开，并提供 `stored`、`included`、`integrity_verified`、`body_path`、实际 `bytes` / `sha256` 和声明值。长度 / SHA 不符时仍保留已取得字节：内联写入 `assets/unverified/`，引用字节继续留在 raw；其 included 为 false，整体为 partial。

`included` 只说明本记录有通过完整性核对的文件字节。它不证明附件是原件、不证明全部资产齐全、不证明同 ID 的文件未更新。`original_verified` 始终 false；preview URL、输入自称 original 或正确 SHA 都不能提升原件结论。多条资产记录可能共用一个 body path，因此 manifest 同时报告 verified_asset_records 与 asset_binary_paths，避免把引用数冒充唯一文件数。

## 输出 ZIP

输出 manifest format 为 `claude-export-suite-archive` version 1，builder version 为 0.2.0。

| 成员 | 内容 |
|---|---|
| `raw/*.body` | 范围内输入响应的保存字节；以实际 SHA 校验 |
| `captures.jsonl` | HTTP 状态、表示方式、product、来源、过滤参数、raw 路径和字节校验 |
| `entities.jsonl` | 识别出的完整对象及所有观察版本；包含 payload、native ID、来源 pointer |
| `messages.jsonl`、`conversations.jsonl` | 消息 / 会话对象投影，不删除 sibling 分支 |
| `code-events.jsonl` | JSON 响应中识别出的 event 对象；未识别对象仍在 raw |
| `events.jsonl` | SSE frame / control / unfinished tail，保留字节区间 |
| `tasks.jsonl`、`schedules.jsonl`、`sessions.jsonl`、`runs.jsonl` | 各类已识别对象 |
| `tool-calls.jsonl`、`tool-results.jsonl` | 工具记录，完整 payload 保留 |
| `projects.jsonl`、`artifacts.jsonl` | 项目 / artifact 对象 |
| `relationships.jsonl` | 来自明确字段或子对象的引用关系及 source pointer |
| `assets.jsonl`、`assets/verified/*.bin`、`assets/unverified/*.bin` | 资产记录与内联字节；引用 capture 时正文复用 raw |
| `dom/*.json` | 单独保存的允许页面 DOM 快照 |
| `jobs.jsonl`、`provenance.json` | 经过传输凭据清理的输入元数据，保留未知非敏感字段 |
| `coverage.json`、`issues.jsonl`、`ISSUES.md` | 计算后的范围、各 product 覆盖和缺口 |
| `readable/transcript.md` | 文本阅读投影，动态围栏保护输入内容 |
| `manifest.json`、`SHA256SUMS` | 文件清单、计数、来源 SHA 与成员 SHA |

不按缺失 ID 去重；同 ID 不同 payload 留为不同版本；相同 ID / scope / product / payload 的重复观察合并 source_refs。未知块仍在完整 payload 和 raw 中。关系表只依赖明确字段，例如 parent_message_uuid、session_id、task_id、trigger_id、run_id、tool_use_id 和附件子对象；目标归属未核实时标 `unresolved_native_reference`，不凭相似标题猜关联。

SSE 按字节解析完整事件、注释控制帧与未结束尾部；JSON / JSONL 则派生可识别对象。XHR / HAR 具有各自的 body_representation，不宣称网络 wire bytes；HAR 文本重新编码这一事实不会被掩盖。

## 完整性和本轮验收

整体和 `coverage.products` 都只会输出 unverified 或 partial。每个 product 独立记录观察数量、资产验证数、DOM 数及 gaps；expected_total 始终未知。服务端枚举 / 分页终止 / 所有分支 / 原始附件的完整性必须由采集器和真实验收另外提供证据，离线工具不依照来源自报的 complete 升级结论。

事件请求带非空 exclude_types 时，归档保留过滤参数并记 `event_types_filtered`；不能用过滤后的列表冒充全部调用。独立 Scheduled 与 Duet 的计划各自统计，某个页面为空不能证明另一产品也为空。

本轮自动回归：**27 项通过，原有 14 项保持不变，新增 13 项合成 fixture**。覆盖新内容族与拒绝路径、产品和原 ID、分支与工具关系、过滤事件、空文本、内联 / 引用资产、断链 / 二义 / 完成态 / SHA / 长度、非 downloaded 资产状态不升级、元数据清理、不提升来源完整性、DOM 不作为总数、非法版本 / schema。既有 ZIP 路径、拒覆盖、失败清理、SSE、长中文、缺 ID 与版本保留、HAR 凭据省略、动态 Markdown 围栏和成员 SHA 回归仍通过。

真实账号的统一全量采集与浏览器安装验收：**尚未完成**。上述结果证明离线处理逻辑可通过这些 fixture，不证明当前服务端 API 的响应 schema、可读权限或全账号覆盖。

## v0.5 浏览器归档

浏览器直接生成的 ZIP 仍含唯一 capture.json，另外含 Markdown / JSONL、资产索引、有限数量的直接资产以及 SHA256SUMS。最多 2,000 个直接资产文件以兼容离线导入成员数上限。跨批次合并保留 selected_run_ids 和逐响应 run_id；详细语义见 PROTOCOL.md。阅读版不是原始备份。
