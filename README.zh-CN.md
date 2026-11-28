# Claude Export Suite

[English](README.md) · 简体中文

将你在 Claude 网页中可访问的 Chat、云端 Code、Duet、项目、作品和计划集中为本地可校验归档。

**v0.8.0 · 公开预览版 · MIT**

[版本下载](https://github.com/dwgx/Claude-Export-Suite/releases) · [GitHub 源码](https://github.com/dwgx/Claude-Export-Suite)

## 三步开始

1. 安装 [Tampermonkey](https://www.tampermonkey.net/)。打开并审阅 [用户脚本](dist/claude-export-suite.user.js)，通过油猴新建脚本粘贴完整源码并保存，或使用浏览器支持的 .user.js 安装流程。
2. 打开 Claude，点击圆形浮窗。选定产品和工作区；可点击「收集历史」，或启用页面采集并刷新。Duet 和 Code 支持已核对的目录启动路径，不需要先积累观察记录；其他入口仍受已发现范围约束。
3. 下载 ZIP。解压后读 readable/transcript.md（人类）或 records.jsonl（AI），先看 coverage.json 和 view-coverage.json。

支持拖动、右键复位、中英文切换、暂停与续作、多批次选择。ZIP 默认包含原始响应、派生阅读视图、可取得并校验的资产及 SHA256SUMS。Markdown、JSONL、JSON 也能单独下载。

| 产品 | 当前采集范围 |
| --- | --- |
| Chat | 已取得的会话树、分支、工具对象 |
| Cloud Code | 已取得的 session 和分页事件 |
| Duet | 频道、已核对的消息/Tasks 路径、明确关联的 Code session |
| Projects | 已观察的目录、详情、文档与文件 |
| Artifacts / Design | 已观察的对象、受支持的同源附件 |
| Scheduled | 已观察的 trigger、计划、运行引用 |

各产品的真实账号完整性尚未证明。不要将成功下载、合成测试通过或 ZIP 哈希通过理解为账号历史全量。访问失效、未知接口、外源附件与被删除记录属于显式边界。

浮窗内 Dashboard 提供总览、档案库、高级设置、诊断四页；支持轻量原始 ZIP、自选派生格式、请求节奏及多份原生 ZIP 的独立校验与原件集合打包。详见中文使用指南。

## 大型历史与续打包

选择本地批次合并，或分批保存 ZIP 后在本地执行：

    python archive.py first.zip second.zip --verify
    python archive.py first.zip second.zip --output combined.zip
    python archive.py combined.zip --verify

Python 3.12+，不安装依赖，不联网。带有 SHA256SUMS 的输入在合并前会验证完整成员集合与 SHA-256；旧无清单输入仅兼容读取，不标为完整验证。输出必须是新文件。

[中文使用指南](docs/USAGE.zh-CN.md) · [归档协议](docs/PROTOCOL.zh-CN.md) · [English protocol](docs/PROTOCOL.md) · [发布说明](docs/RELEASING.zh-CN.md) · [安全模型](docs/SECURITY.md) · [研究记录](docs/RESEARCH.md)

## 开发

    python -B tools/build.py
    node --test tests/test_core.cjs tests/test_collector.cjs tests/test_views.cjs tests/test_catalog.cjs tests/test_dashboard.cjs
    python -B -m unittest discover -s tests -p "test*archive.py"
    python -B tools/check_release.py --source
    python -B tools/build_site.py
    python -B tools/package_release.py

每次发布前检查暂存区、隐私、测试与覆盖范围。公开预览不代表所有产品的真实账号全量验收；正式稳定版仍需要独立验收。Pages 由维护者手动触发审核后的构建。

## 许可与隐私

[MIT License](LICENSE)（[中文说明](docs/LICENSE.zh-CN.md)）。这是独立工具，与 Anthropic 无隶属或授权关系。Claude 是 Anthropic 的商标。

默认不自动观察聊天正文；使用者主动开启或读取。归档在本地，未加密，可能包含敏感信息。不要上传私人归档或把它们提交到 Git。请遵守服务条款、组织政策和访问权限。
