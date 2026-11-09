# Cr 开发约定

这是 Cr 脚手架自身的仓库。`bin/cr.mjs` 负责安装，`scaffold/` 的文件会复制到目标项目；修改后须检查所有 agent 入口、GitHub/GitLab/spec 工作流和测试是否一致。不要在测试时访问真实 PR/MR 或泄露令牌。不要未经用户明确许可提交、推送或发布。

运行 `npm test` 和 `npm pack --dry-run` 验证。保留目标项目已有规则，避免覆盖用户数据；公开或分发之前确认授权与敏感信息。
