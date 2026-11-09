# Git 场景评审指南

当用户没有直接给出 GitLab MR URL，而是要求评审某个 diff、暂存区、最近提交或分支合并时，使用这份指南。

## 常见场景

- `staged`：评审暂存区，适合提交前自检。
- `unstaged`：评审工作区未暂存改动，适合开发过程纠偏。
- `last commit`：评审最近一次提交。
- `merge`：评审 source branch 合入 target branch 的整体影响。
- `changes`：统一评审当前所有未提交改动。

## 边界情况

- 无 diff：明确告知用户，并询问是否改看 staged、last commit 或指定范围。
- 大 diff（例如 >500 行）：先按文件和模块汇总，再分批下钻。
- 混合关注点：按功能域分组发现，不要只按文件顺序扫一遍。

## 建议命令

- staged：`git diff --cached`、`git diff --cached --stat`
- unstaged：`git diff`、`git diff --stat`
- last commit：`git show HEAD`、`git show HEAD --stat`
- merge：`git log <target>..<source> --oneline`、`git diff <target>...<source> --stat`

## 通用检查项

- 是否混入敏感文件、构建产物或本不该提交的文件。
- 是否残留 `console.log`、`debugger`、临时分支逻辑、注释块。
- 变更是否围绕单一目标展开。
- 对大型 diff，是否应该拆分提交或按模块分批评审。

## 输出建议

- 先给变更范围概览，再给问题。
- 需要时附带“是否适合提交 / 是否建议拆分”的结论。
- 如果没有发现问题，也说明未覆盖边界，例如未验证线上配置或外部依赖。