# 评审意见写法指南

## 核心原则

1. 对事不对人。
2. 先解释为什么是问题，再给建议。
3. 结论要具体、克制、可执行。
4. 如果只是风格分歧而不影响正确性、可读性、一致性或维护性，不要报成阻塞问题。

## 推荐格式

```text
[严重级别] 规则ID: 问题简述

问题: 具体问题是什么
原因: 为什么这是问题
建议: 最小修复动作是什么
参考: 对应规范或路径（可选）
```

补充约定：

- 代码元素、路径、字段、命令、接口名用反引号包裹，例如 `tenant_id`、`OrderService.create()`。
- 可以引用规范、官方文档、设计说明或 diff 证据时，优先使用 Markdown 链接，而不是只贴纯文本标题。
- 单条评论尽量拆成短段落或列表，避免用分号串成长句。

## 示例

```text
[建议] DJ-003: 当前循环内访问关联字段会触发 N+1 查询

问题: queryset 没有预加载 `customer`，循环里每次都访问 `order.customer.name`
原因: 数据量放大后会显著增加数据库往返，影响接口耗时
建议: 在查询入口补充 `select_related('customer')`
参考: [Django QuerySet select_related](https://docs.djangoproject.com/en/stable/ref/models/querysets/#select-related)
```

## 避免的表达

- 只给结论，不给证据。
- 用“显然”“肯定”“怎么会”之类带情绪的措辞。
- 把历史包袱或项目既有约束直接说成作者失误。

## 删除类问题

- 使用 `.cr/review/checklists/03-deletion-impact.md` 中的固定骨架。
- 不要批评被删除代码本身的风格。