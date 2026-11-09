# 评审输出示例

## 简洁交互式输出

```markdown
## 发现的问题

### P1
- [代码质量] 查询条件缺少租户边界
  - 证据：当前查询只按对象 ID 过滤
  - 影响：可能读取其他租户数据
  - 建议：补充 tenant_id 过滤并增加越权测试

## 结论

建议在合入前修复以上问题。其余部分未发现实质性问题。

## 剩余风险

- 未验证大数据量下该接口的查询性能。
```

## 带删除影响的输出

```markdown
### P2
- [实现形态] [DEL-IMPACT] 删除旧路由组件可能影响现有页面跳转；证据：菜单配置仍引用对应路由名；建议：补充兼容跳转或移除菜单入口并回归验证。
```

## 无问题但仍完整的输出

```markdown
## 发现的问题

本次未发现需要阻塞合入的实质性问题。

## 已检查范围

- 权限与租户边界
- 查询形态与事务边界
- 空值、空集合和重复提交路径

## 未覆盖范围

- 未在真实生产数据量下验证性能
- 未执行完整回归测试或迁移演练

## 剩余风险

- 如果该接口会在大批量导入场景下调用，仍建议补一组性能或批量测试。
```

## 带 `cr-report` 的 GitLab 输出

```cr-report
{
  "summary": {
    "title": "Cr Review Summary",
    "body": "本次评审发现 2 个问题。"
  },
  "findings": [
    {
      "severity": "high",
      "dimension": "代码质量",
      "title": "查询缺少租户边界",
      "evidence": "过滤条件只按对象 ID 查询。",
      "impact": "可能读取其他租户数据。",
      "recommendation": "补充 tenant_id 过滤并增加越权测试。",
      "location": {
        "path": "backend/service.py",
        "newLine": 87
      }
    }
  ],
  "openQuestions": [
    "该资源是否允许跨租户共享？"
  ],
  "residualRisks": [
    "尚未验证生产规模下的耗时。"
  ]
}
```

提交到 GitLab 后，摘要 note 可以整理成下面这种更紧凑的卡片式结构：

```markdown
# Cr Review Summary

- 结论：建议在合入前修复以下问题。
- 问题统计：共 `2` 个，高 `1` / 中 `1` / 低 `0`
- 详情：问题已按条目分别回帖。

## 开放问题

- 该资源是否允许跨租户共享？

## 剩余风险

- 尚未验证生产规模下的耗时。
```

单条 discussion 建议整理成下面这种结构：

```markdown
## 查询缺少租户边界

- 严重级别：`高`
- 维度：`代码质量`
- 位置：`backend/service.py:87`
- 证据：
  - 查询条件只按对象 ID 过滤，没有附加 `tenant_id`。
  - 变更位置在 `TenantService.getById()` 调用链。
- 影响：
  - 可能读取或覆盖其他租户的数据。
- 建议：
  - 在查询入口补充 `tenant_id` 过滤，并增加越权测试。
- 参考：
  - [OWASP ASVS 4.0 - V4 Access Control](https://owasp.org/www-project-application-security-verification-standard/)
```