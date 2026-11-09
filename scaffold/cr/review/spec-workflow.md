# Spec 评审工作流

当用户显式调用 `/cr --spec <spec-name>`，或明确要求“按某个 spec 对当前本地改动做 review”时，优先使用这套工作流。

## 目标

1. 直接评审当前工作区里的本地改动，而不是 GitLab Merge Request。
2. 把 `changes/<spec-name>/` 或 `openspec/changes/<spec-name>/` 下的规格内容作为一等输入。
3. 在 `.cr/spec/` 下按 spec 保存可持续迭代的本地评审报告与上下文，供后续规格工具或人工继续修改，同时默认避免被提交。

## 准备命令

在目标仓库根目录执行：

```bash
node .github/scripts/cr-spec.mjs prepare <spec-name> .
```

这个命令会完成以下动作：

- 解析 spec 名称，并优先查找 `changes/<spec-name>/`，找不到时再查找 `openspec/changes/<spec-name>/`。
- 读取 spec 目录内容，生成当前规格快照。
- 基于当前仓库工作区状态和 spec 快照计算一个稳定的 review hash。
- 返回 `specPath`、`metadataPath`、`reportPath`，其中报告与 metadata 都固定落在 `.cr/spec/<spec-name>/` 下的 `review-<hash>.{md,json}`。
- 在仓库根目录写入 `.cr/spec/<spec-name>/` 作为该 spec 的本地评审历史目录。

## 评审输入

spec 模式下，评审输入至少包括以下两部分：

- 当前工作区里的代码改动
- 目标 spec 目录中的规格文件

如果用户还提供了额外的关注点、设计文档、验收标准或业务背景路径，也应一起作为评审输入。

## 输出要求

- 报告直接写入 `reportPath`，不提交到 GitLab。
- `.cr` 整体默认由 `.gitignore` 忽略，因此 spec 模式的评审历史默认不进入版本控制；如果团队希望把某一轮评审结果纳入提交，应由用户自行决定是否复制或迁移到可提交目录。
- 报告默认使用普通 Markdown 即可；只有后续明确需要机器结构化消费时，才额外在顶部加入 `cr-report` 代码块。
- 评审结论应先列问题，再给总体结论。
- 如果没有实质性问题，也要写明剩余风险、未验证假设，以及 spec 与代码之间仍需确认的地方。

## 产物约定

- Spec 元数据：`.cr/spec/<spec-name>/review-<hash>.json`
- Spec 评审报告：`.cr/spec/<spec-name>/review-<hash>.md`

如果同一份代码快照和 spec 快照重复执行评审，生成的 hash 会相同，报告路径也会保持一致。

## 补充规则

- 评审 spec 模式时，不要要求 GitLab token，也不要调用 `cr-gitlab.mjs submit`。
- 评审时应同时检查“规格是否自洽”和“当前代码实现是否符合规格”。
- 如果当前工作区没有与该 spec 相关的有效代码改动，需要在报告中明确指出这个上下文缺口。
