# 评审参考索引

这份索引用于把共享评审资料按“场景、主题、技术栈”三种方式组织起来，方便 agent 和人工快速检索。

## 建议加载顺序

1. 先读 `.cr/review/overview.md`，确认四维评审主线。
2. 再读当前文件，按场景选择需要的补充资料。
3. 如果项目已有强约束，优先读取仓库自己的规则入口，再结合对应技术栈文档中的项目约束小节。
4. 最后才下钻到框架和专项清单。

## 按场景检索

- GitHub PR 评审：`.cr/review/github-pr-workflow.md`
- GitLab MR 评审：`.cr/review/gitlab-mr-workflow.md`
- Spec 评审：`.cr/review/spec-workflow.md`
- Git diff / staged / last commit 场景：`.cr/review/guides/git-review-scenarios.md`
- 需要结构化报告：`.cr/review/report-template.md`
- 需要报告示例：`.cr/review/guides/report-examples.md`
- 需要统一评论措辞：`.cr/review/guides/review-writing.md`
- 需要量化评分：`.cr/review/guides/review-scoring.md`

## 按通用主题检索

- 通用评审检查项：`.cr/review/checklists/01-general-review.md`
- SOLID 与架构异味：`.cr/review/checklists/02-solid-principles.md`
- 删除影响与迭代计划：`.cr/review/checklists/03-deletion-impact.md`
- 前端安全：`.cr/review/checklists/04-frontend-security.md`
- 前端性能与质量：`.cr/review/checklists/05-frontend-quality.md`
- 后端安全：`.cr/review/checklists/06-backend-security.md`
- 后端 Python/Django 质量：`.cr/review/checklists/07-backend-python-django.md`

## 按技术栈检索

- 四维基线：`.cr/review/dimensions/`
- Vue 基线：`.cr/review/stacks/frontend-vue.md`
- Python 基线：`.cr/review/stacks/backend-python.md`
- Django 基线：`.cr/review/frameworks/django.md`
- Go / Java 扩展入口：`.cr/review/stacks/extend-go-java.md`
- FastAPI 扩展入口：`.cr/review/frameworks/extend-fastapi.md`
- 评论风格基线：`.cr/review/style/google-styleguide.md`

## 检索建议

- 遇到“这个问题该不该报”时，先看 `01-general-review.md` 与对应技术栈基线。
- 遇到“删除代码是否安全”时，先看 `03-deletion-impact.md`，不要把历史遗留风格问题报成删除问题。
- 遇到“项目强约束与通用最佳实践冲突”时，优先相信仓库事实，再回到对应技术栈文档里的项目约束小节解释偏差原因。
- 遇到前端 i18n、XSS、Composition API、固定 alias 或分层约束时，先看对应栈或框架文档，再回到共享清单补充证据和影响。