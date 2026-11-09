# 评审报告模板

当你需要稳定、结构化的评审输出时，使用这个模板。

如果当前是 spec 模式，默认只需要生成 Markdown 报告并写入 `.cr/spec/<spec-name>/review-<hash>.md`。这样评审历史默认留在本地且不提交。只有后续明确需要机器结构化消费时，才额外添加 `cr-report` 代码块。

## GitLab / GitHub 结构化块

如果报告需要自动拆成 GitLab discussion 或 GitHub PR 评论，请在报告顶部先放一个 `cr-report` 代码块：

```cr-report
{
   "summary": {
      "title": "Cr Review Summary",
      "body": "本次评审共发现 2 个问题。"
   },
   "findings": [
      {
         "severity": "high",
         "dimension": "代码质量",
         "title": "缺少租户边界校验",
         "evidence": [
            "查询条件只按对象 ID 过滤，没有附加 `tenant_id`。",
            "变更位置在 `TenantService.getById()` 调用链。"
         ],
         "impact": "可能读取或覆盖其他租户的数据。",
         "recommendation": "在查询入口补充 tenant_id 过滤，并增加越权测试。",
         "references": [
            {
               "label": "OWASP ASVS 4.0 - V4 Access Control",
               "url": "https://owasp.org/www-project-application-security-verification-standard/"
            }
         ],
         "location": {
            "path": "backend/service.py",
            "newLine": 87
         }
      },
      {
         "severity": "medium",
         "dimension": "实现形态",
         "title": "迁移脚本缺少回滚说明",
         "evidence": "本次变更新增数据迁移，但没有注明回滚策略。",
         "impact": "上线失败时缺少安全回退路径。",
         "recommendation": "补充回滚步骤或显式声明不可逆原因。"
      }
   ],
   "resolutions": [
      {
         "discussionId": "87805b7c09016a7058e91bdbe7b29d1f284a39e6",
         "reason": "本轮复核结合最新回复与代码确认已修复，可以 resolve。"
      }
   ],
   "openQuestions": [
      "业务上是否允许跨租户共享该资源？"
   ],
   "residualRisks": [
      "尚未验证生产规模下的批量迁移耗时。"
   ]
}
```

说明：

- GitHub 使用同一结构。`discussionId` 从 GitHub `review-state` 获取；内联线程可自动解决，无法挂线的普通评论会被标记为已解决。

- 带 `location` 的 finding 会优先发成 GitLab inline diff discussion。
- 如果 `location` 只提供文件行号，提交脚本会结合 MR 当前 diff 自动补齐 GitLab 需要的 diff position；例如上下文行会自动补出对应的 `oldLine`。
- 如果 `location` 指向的行不在当前 MR diff hunk 中，但文件仍在 MR diff 里，提交脚本会优先把评论挂到同文件最近的 diff 行，并在评论正文里保留原始位置说明。
- 如果你已经能准确给出 GitLab diff 坐标，也可以显式传入 `oldLine` 和 `newLine`。
- `evidence`、`impact`、`recommendation` 既可写字符串，也可写字符串数组；数组会渲染成更易读的列表。
- `references` 支持字符串数组，或 `{ "label", "url", "note" }` 对象数组；提交后会渲染为 Markdown 链接列表。
- 不带 `location` 的 finding 会发成 MR 概览线程。
- `resolutions` 用于复核场景。每个条目至少提供 `discussionId`；如提供 `reason` 或 `reply`，脚本会先在原 discussion 下追加复核说明，再自动 resolve。
- GitLab 评审基线使用 MR 元数据里的 `base_sha...HEAD`；GitHub 以 prepare 返回的 `diffBaseSha` 和 `headSha` 为基线（例如 `git diff <diffBaseSha> <headSha>`）。如果问题来自 diff 外上下文，但与变更直接相关，`location` 应填写关联性最高的 diff 行，并在 `evidence` 里补充真实证据位置。
- 如果整个报告没有 `cr-report` 代码块，提交脚本会退回成一条普通 note。

## 问题列表

1. 严重级别：高 | 中 | 低
   维度：业务契合度 | 架构方向 | 实现形态 | 代码质量
   证据：哪段代码、配置或规格细节可以证明这个问题
   影响：可能导致什么故障、回归或维护成本上升
   建议：能够合理修复问题的最小改动

每个问题都按这个结构展开。

## 无问题时的最低输出

如果没有发现实质性问题，也不要只写“LGTM”或“未发现问题”，至少补齐以下信息：

- 本次实际检查了哪些范围，例如权限、事务、查询、边界条件、前端渲染链路。
- 哪些部分没有验证，例如迁移脚本、生产数据量、外部依赖、真实运行环境。
- 是否存在需要后续验证的剩余风险。

## 评论风格

- 评论应具体、克制、可执行。
- 优先说明为什么是问题，再给出修复方向。
- 代码元素、路径、字段、命令、接口名优先用反引号包裹，例如 `tenant_id`、`npm run check`。
- 能引用规范、官方文档、设计说明或 MR 证据时，优先补充 Markdown 链接。
- 如果只是风格分歧而不影响可读性、一致性、正确性或维护性，不应作为阻塞问题。
- 默认参考 `.cr/review/style/google-styleguide.md`。
- 需要统一评论措辞时，可补充参考 `.cr/review/guides/review-writing.md`。

## 可选评分

如果用户需要量化评估，可在正文中补充评分，但评分不应替代结论。评分基线可参考 `.cr/review/guides/review-scoring.md`。

## 补充示例

需要示例时，可参考 `.cr/review/guides/report-examples.md`。

## 开放问题

- 缺失的业务规则
- 缺失的规格澄清
- 缺失的环境或运行时假设

## 剩余风险

- 尚未被测试覆盖的区域
- 因缺少上下文而无法确认的区域
- 需要在接近生产环境下进一步验证的区域
