# AI 代码评审手册

这份手册定义了一套可被多个代码 agent 共享的评审工作流，包括 Copilot、Claude Code、Codex 和 OpenCode。

## 目标

把代码评审当作分层的专业判断过程，而不是语法或风格检查。评审者需要判断：改动是否符合业务、是否符合架构、是否符合当前代码库、以及是否在代码细节上正确。

在正式下钻前，建议先阅读 `.cr/review/index.md`，再按场景、主题和技术栈加载对应资料。

## 四个强制评审维度

1. 业务与规格契合度
2. 架构方向
3. 实现形态
4. 代码质量细节

## 评审层次示意

![AI 代码评审层次示意](./review-hierarchy.svg)

## 建议的评审顺序

1. 理解项目背景和业务词汇。
2. 优先从显式业务文档和 OpenSpec 理解产品预期；如果缺失，则从仓库代码和现有文档反向推断。
3. 理解现有架构和模块边界。
4. 理解实际 diff 以及相邻代码。
5. 应用技术栈和框架的专项检查。
6. 给出带有明确严重级别和依据的评审结论。

## 当前支持的技术栈

- 前端：Vue
- 后端语言：Python
- 后端框架：Django

## 高效检索入口

- 统一索引：`.cr/review/index.md`
- 通用检查清单：`.cr/review/checklists/01-general-review.md`
- SOLID 与架构异味：`.cr/review/checklists/02-solid-principles.md`
- 删除影响与迭代计划：`.cr/review/checklists/03-deletion-impact.md`
- 评论写法：`.cr/review/guides/review-writing.md`
- 评分参考：`.cr/review/guides/review-scoring.md`
- Git 场景评审：`.cr/review/guides/git-review-scenarios.md`

## 代码评审风格基线

代码评审中的风格判断与评论表达，默认参考 Google Style Guide：

- `.cr/review/style/google-styleguide.md`

这意味着：

- 优先保障可读性、可维护性和一致性。
- 评论应具体、可执行，并尽量给出替代方案。
- 不要因为与改动主线无关的格式问题制造额外 churn。
- 项目已有明确规范时，以项目规范和局部一致性为准。

## 扩展入口

- `.cr/review/stacks/extend-go-java.md`
- `.cr/review/frameworks/extend-fastapi.md`

如果要支持 Go、Java、FastAPI 或其他框架，应先补充这些文件，再将其作为正式评审规则使用。

如果目标仓库已有强约束，例如固定 Vue 版本、禁止某种写法、固定模块 alias 或分层隔离要求，应优先相信仓库本身的规则，再回到对应技术栈文档中的项目约束小节执行评审。

## 业务知识与 OpenSpec 联动

评审过程应优先相信项目事实，而不是通用最佳实践。因此，评审者应主动从以下来源提取上下文：

- 用户明确提供的项目背景、业务规则、领域说明或设计文档路径
- 项目 `openspec/` 目录
- 仓库代码、测试、模型、迁移、接口定义和现有说明文档

当项目事实与通用惯例冲突时，评审者应解释冲突，而不是无声地套用通用规则。

如果缺少显式业务上下文文件，评审者仍应从以下线索中提取项目事实：

- 目录结构与模块边界
- 领域模型、schema 和迁移文件
- API 路由、请求响应结构与权限校验
- 测试用例、测试数据和 fixture
- 常量、枚举、状态机与错误码

## GitHub Pull Request 工作流

如果用户提供 GitHub PR 地址，应先阅读主仓库的 `.cr/review/github-pr-workflow.md`，在隔离 worktree 中评审，并按流程自动回帖。

## GitLab Merge Request 工作流

如果用户直接提供的是 GitLab Merge Request URL 或 MR ID，应先阅读 `.cr/review/gitlab-mr-workflow.md`，再开始评审。若用户同时提供 `--story <story-id-or-url>`，应优先把该 story 视为业务理解上下文的一部分。

推荐流程如下：

1. 运行 `node .github/scripts/cr-gitlab.mjs prepare <gitlab-mr-url-or-id> . [--story <story-id-or-url>]`。
2. 读取脚本输出中的 `worktreePath`、`metadataPath`、`reportPath`、`primaryRepositoryPath`，以及可能存在的 `storyContextPath`。评审代码和报告使用 `worktreePath`，Cr 规则和脚本从 `primaryRepositoryPath` 读取或运行。
3. 读取 `metadataPath` 中的 MR 元数据；如果其中 `storyContext.status` 为 `resolved`，优先读取 `storyContext.storyContextPath` 或脚本输出的 `storyContextPath`。
4. 读取 `primaryRepositoryPath/.cr/review/index.md`，按场景选择补充资料。
5. 继续执行本手册定义的四维评审流程。
6. 如果希望自动拆成多条 GitLab discussion，在报告顶部加入 `cr-report` 结构化 JSON 块。
7. 报告生成后，从主仓库运行 `node .github/scripts/cr-gitlab.mjs submit <gitlab-mr-url-or-id> --report <report-path> --no-cleanup` 自动回帖到 MR。
8. 流程结束后，主动询问用户是否需要清理本次 worktree；提醒清理会删除其中的报告及其他文件，确认并备份后，在 `primaryRepositoryPath` 下运行 `node .github/scripts/cr-gitlab.mjs cleanup <primaryRepositoryPath> --worktree <worktreePath>`。

## Spec 工作流

如果用户直接提供的是 `/cr --spec <spec-name>`，应先阅读 `.cr/review/spec-workflow.md`，再开始评审。

推荐流程如下：

1. 运行 `node .github/scripts/cr-spec.mjs prepare <spec-name> .`。
2. 读取脚本输出中的 `specPath`、`metadataPath`、`reportPath`，并确认本次评审要同时覆盖 spec 内容和当前工作区代码改动；spec 模式的评审产物默认保存在 `.cr/spec/<spec-name>/` 下。
3. 读取 `metadataPath` 中的 spec 元数据，再读取 `specPath` 下的规格文件。
4. 读取 `.cr/review/index.md`，按技术栈选择补充资料。
5. 继续执行本手册定义的四维评审流程。
6. 报告生成后，直接写入 `reportPath`，不要提交到 GitLab；由于 `.cr` 默认被忽略，这些审核历史默认也不会进入版本控制，是否提交由用户自行决定。

## 评审输出标准

每个问题都应回答四个问题：

1. 涉及的是哪个评审维度？
2. 有哪些证据支持这个判断？
3. 它会对用户、系统运行或维护性造成什么影响？
4. 最合理的修复建议是什么？

如果没有发现实质性问题，也要明确写出，并列出仍未验证的部分。如果业务上下文主要来自代码推断，也应说明这一点。

评审评论的写法默认参考 Google Style Guide：应具体、克制、面向改进，而不是泛泛而谈。
