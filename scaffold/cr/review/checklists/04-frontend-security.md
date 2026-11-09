# 前端安全清单

## P0 / 高优先级问题

| 规则 ID | 关注点 |
|---------|--------|
| SEC-001 | XSS：`v-html`、`innerHTML`、`dangerouslySetInnerHTML` |
| SEC-003 | URL 注入：`javascript:`、`data:`、未校验跳转 |
| SEC-004 | 敏感数据落到 `localStorage` / `sessionStorage` |
| SEC-010 | 前端硬编码密钥、凭证或敏感配置 |
| SEC-012 | 开放重定向、未校验目标地址 |

## P1 / 中高优先级问题

| 规则 ID | 关注点 |
|---------|--------|
| SEC-002 | 用户输入缺少校验或转义 |
| SEC-005 | Token 暴露在 URL、日志或不安全存储位置 |
| SEC-006 | 只依赖前端做权限控制 |
| SEC-007 | 敏感写操作缺少 CSRF 保护 |
| SEC-008 | 依赖已知漏洞未处理 |

## P2 / 补充检查

| 规则 ID | 关注点 |
|---------|--------|
| SEC-009 | 外部 CDN 资源缺少 SRI |
| SEC-011 | 未考虑点击劫持或 frame 限制 |

## 检查路径

- 搜索 `v-html`、`innerHTML`、`document.write`、`eval`、`new Function`。
- 搜索 `window.location`、`window.open`、动态 `href`。
- 搜索 `localStorage.setItem`、`sessionStorage.setItem`。
- 搜索 `token`、`secret`、`password`、`apiKey` 等硬编码敏感词。

## 评审提示

- 指出风险时，要同时说明可利用方式和影响面。
- 前端权限控制类问题，应明确区分“UI 控制”与“安全边界”。
- 如果项目已有平台级统一防护，也应说明本次改动是否正确复用了这些能力。