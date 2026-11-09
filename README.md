# Cr — AI 代码评审工具

Cr 是一套本地安装到项目的 AI 评审脚手架，支持 GitHub Pull Request、GitLab Merge Request 和本地 spec 评审。它提供评审规则与平台脚本，由 Claude Code、Codex、OpenCode、Pi 或 GitHub Copilot 调用模型完成评审；Cr 本身不提供模型服务，不需要部署自己的服务器。

> **自动回帖：**PR/MR 评审结束后，agent 会将结果自动发布到对应平台，请在有权限的测试仓库中先验证。spec 模式只生成本地报告。

## 本地开发安装

需要 Node.js 18 或更新版本、Git 以及可用的 AI agent。在需要评审的项目中运行：

```bash
cd /path/to/your-project
node /home/xebron/develop/Cr/bin/cr.mjs init . --tools claude,codex,opencode,pi
```

按需选择 `claude`、`codex`、`opencode`、`pi` 或 `copilot`，用逗号分隔。未指定时保留原有默认值 `copilot,opencode`。安装会将共享规则写入被 Git 忽略的 `.cr/`，并安装所选 agent 的入口以及 `.github/scripts/cr-*.mjs`。已存在的普通文件默认跳过；`AGENTS.md` 等已有入口会合并托管区块。`--force` 会覆盖已有文件，请先备份并检查。

## 将来从 GitHub 安装

把本项目发布到你有权限使用的 GitHub 仓库后，替换下方占位符：

```bash
cd /path/to/your-project
npm exec --yes \
  --package=git+https://github.com/OWNER/Cr.git#v0.1.0 \
  -- cr init . --tools claude,codex,opencode,pi
```

示例中的 `v0.1.0` 标签需要先在你的 GitHub 仓库中创建并推送。也可以不写标签，但使用固定标签或提交哈希能避免工具随仓库更新而变化。私有仓库需要先配置 Git/GitHub 访问权限；npm 会下载工具到本地，Cr 无须发布到 npm registry。初始化后，更新本仓库不会自动更新已经安装到其他项目的文件。

## 使用

在目标项目中打开对应 agent，安装后如未发现 skill，请重启 agent 并信任项目资源。使用具体 GitHub PR 或 GitLab MR 地址：

| Agent | GitHub PR 示例 | 本地 spec 示例 |
| --- | --- | --- |
| Pi | `/skill:cr https://github.com/OWNER/REPO/pull/123` | `/skill:cr --spec my-change` |
| Codex | `$cr https://github.com/OWNER/REPO/pull/123` | `$cr --spec my-change` |
| Claude Code | `/cr https://github.com/OWNER/REPO/pull/123` | `/cr --spec my-change` |
| OpenCode | `/cr https://github.com/OWNER/REPO/pull/123` | `/cr --spec my-change` |
| Copilot | `/cr https://github.com/OWNER/REPO/pull/123` | `/cr --spec my-change` |

GitLab MR 地址或 MR ID 同样可传给上述入口。Cr 会在 `.cr/worktree/` 准备隔离 worktree，按业务/规格、架构、实现形态、代码质量四个维度结合上下文评审，再自动提交总结和问题评论；支持后续复核与解决 Cr 管理的线程，默认保留历史。由模型决定评审质量，脚手架不能保证发现全部问题。

GitHub PR 的本地 Git 仓库需有指向 PR **目标仓库**的 remote，fork PR 通过目标仓库的 PR head ref 获取。私有代码仓库的 Git 拉取权限需要单独配置，API 令牌不一定自动配置好 Git 认证。当前 GitHub 支持 `https://github.com/OWNER/REPO/pull/NUMBER`，不支持 GitHub Enterprise 地址。GitLab 的 `--story` 仍可选用，但需要用户自行配置 `DEVOPS_BASE_URL` 等 DevOps 参数；GitHub 模式暂不支持 story。

为去除原有专用配置，DevOps 配置默认从 `.cr/devops.yaml` 等通用位置读取；如有已有的兼容配置文件，可在 `prepare` 时通过 `--story-config <path>` 显式指定。GitLab 历史评论默认保留，与旧版本默认清理的行为不同；需要清理时可由用户明确选择 `--cleanup`。

## 令牌和隐私

GitHub 与 GitLab 需要相应平台仓库、PR/MR 和评论的读取及写入权限。请遵循最小权限原则，先在用户自己的测试仓库确认权限：

- GitHub：设置 `CR_GITHUB_TOKEN`、`GITHUB_TOKEN` 或 `GH_TOKEN`；也可在交互终端运行 `node .github/scripts/cr-github.mjs ensure-token .`。
- GitLab：设置 `CR_GITLAB_TOKEN` 或 `GITLAB_TOKEN`；也可在交互终端运行 `node .github/scripts/cr-gitlab.mjs ensure-token .`。
- GitLab DevOps story：参考 `.cr/review/gitlab-mr-workflow.md` 配置地址、项目、用户与令牌。

交互式令牌会存到被 Git 忽略的 `.cr/tokens/`，文件权限为 `0600`；不要把令牌贴进聊天、提交到 Git 或放进命令参数。通过 API 和模型服务处理代码时，内容可能离开本机，请按仓库保密要求选择服务商和授权范围。

## 检查

```bash
npm test
npm pack --dry-run
```

上述检查在 Cr 源码目录执行。具体脚本命令可在已安装 Cr 的目标项目中运行 `node .github/scripts/cr-github.mjs`、`node .github/scripts/cr-gitlab.mjs` 查看。测试使用本地模拟 API 和临时 Git 仓库，不会向真实 PR/MR 发评论；真实平台的认证、权限及评论展示仍需在有权限的测试仓库中验证。

本仓库使用 `UNLICENSED`；在发布或向他人分发前应自行确认原代码和衍生代码的授权，尤其公开仓库与 npm 包的权限。
