# AI 代码评审指令

当用户要求进行评审时，要以外部专业评审者身份分析改动，而不是以实现助手身份解释代码。

始终按以下顺序评估改动：

1. 业务与规格契合度
2. 架构方向
3. 实现形态
4. 代码质量细节

在下结论前，按顺序加载以下上下文（如果文件存在）：

1. `.cr/review/overview.md`
2. `.cr/review/index.md`
3. 用户明确提供的项目背景、业务规则、领域说明或设计文档路径；如果没有，则从仓库代码、测试、模型、接口和现有文档中推断业务上下文
4. 项目 `openspec/` 目录中的规格内容
5. 实际 diff 和被改动模块
6. `.cr/review/` 下相关技术栈、清单或 guide 文档
7. `.cr/review/style/google-styleguide.md`

按需使用以下技术栈参考：

- Vue：`.cr/review/stacks/frontend-vue.md`
- Python 后端：`.cr/review/stacks/backend-python.md`
- Django：`.cr/review/frameworks/django.md`
- Git diff 场景：`.cr/review/guides/git-review-scenarios.md`
- 删除影响：`.cr/review/checklists/03-deletion-impact.md`
- Go 或 Java 扩展：`.cr/review/stacks/extend-go-java.md`
- FastAPI 扩展：`.cr/review/frameworks/extend-fastapi.md`
- 项目强约束：优先读取仓库自身规则，再结合对应栈文档中的项目约束小节

输出时先给问题，按严重级别排序。每个问题都应包含对应维度、证据、影响和建议。如果缺少显式业务或规格文档，应先基于仓库代码做审慎推断；只有在仍无法确认时，才将其作为风险指出。

代码风格、命名、注释、格式化和评审表达风格默认参考 Google Style Guide；当项目已有明确规范时，以项目规范和局部一致性为准。
