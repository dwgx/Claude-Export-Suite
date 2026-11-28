# 中文发布流程

当前版本采用公开预览发布；正式稳定版需另做真实账号验收。Git 本地提交、GitHub 仓库及 Pages 的准备工作和公开部署是不同动作。

## 本地验收

先构建、测试、执行源码白名单检查；暂存准确文件后再执行 tools/check_release.py --staged，审查 Git diff 与历史。使用 tools/build_site.py 构建中英文静态站点，tools/package_release.py --committed 从已提交的审核源码生成仅含公开源码/安装脚本/文档的发布候选文件。所有包与真实聊天归档分离。

## 公开前必须确认

- 在真实账号中逐产品验收：Chat 分支、Code 工具事件、Duet Tasks、调度、附件和工作区。
- 确认版权署名、仓库名称、可见性、真实测试结论以及源文件清单。
- 决定是否公开、推送、创建预发行或正式 Release，以及是否启用 Pages。
- GitHub Pages 可能公开可访问；不要把私有数据、调试快照或用户导出交给 Pages。

## 发布（仅在明确授权后）

GitHub 仓库创建后，先检查远端身份，再推送审核过的提交。使用 .github/workflows/pages.yml 的手动发布流程；docs/pages.workflow.example.yml 保留为参考。选择 Settings → Pages → GitHub Actions，并由维护者在 main 分支上以 approval=PUBLISH 手动确认发布。实际 URL 必须以部署返回为准。

CI 仅用读权限，Actions 固定为已查证提交 SHA。固定版本不是永久安全保证，需要定期复核上游更新。
