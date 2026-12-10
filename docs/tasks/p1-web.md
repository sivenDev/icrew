# P1 Web 界面（交给 agy）

你负责 `packages/web`：Crew 的 Web/PWA 客户端。后端（`packages/server`、`packages/shared`、`packages/cli`）由 Claude Code 负责，**不要改它们**。

## 先读

1. `docs/design.md`：重点是 **8.2 数据模型、8.3 用户 API 与 SSE 规则、8.8 界面要点、4.5 审批卡片的「卡片内容」、7.4 认证与 CSRF/XSS**。
2. `packages/shared/src/models.ts`、`packages/shared/src/api.ts`：前后端唯一的契约（zod schema + 类型 + `API` 路径表）。直接 `import { … } from '@crew/shared'` 使用。

## 跑起来

```sh
pnpm install
pnpm dev:fake          # 后端：FakeHerdr，http://127.0.0.1:7420，登录 token 固定为 dev
```

- fake 模式预置两个 bot：`fixer`（本机）、`reviewer`（在模拟的远程机器 fake-remote 上）。数据在 `.crew/dev-fake/`，删掉这个目录即重置。
- 在聊天里发这些消息可以触发各种状态（Server 直接拦截，不进投递队列）：
  `/fake block`（Bash 权限审批）、`/fake question`（提问）、`/fake unknown`（认不出的提示框）、`/fake auth`（需要登录）、`/fake unblock`、
  `/fake offline` / `/fake online`（机器断线/恢复，约 10 秒内生效）、`/fake error`、`/fake long`（长 Markdown，含表格、代码、危险链接和 `<script>`）、
  `/fake nonotify`、`/fake badfile`、`/fake exit`（终端退出）。普通文字会在约 1.5 秒后收到回声。
- 用 curl 看接口：`curl -H 'Authorization: Bearer dev' http://127.0.0.1:7420/api/bots`

## 技术要求

- React + Vite + TypeScript（strict，沿用仓库根的 `tsconfig.base.json`），UI 可以用 Tailwind。包名 `@crew/web`，依赖 `"@crew/shared": "workspace:*"`。
- `package.json` 的 scripts 至少有：`dev`（Vite，端口 5173，代理 `/api`、`/bot` 到 `http://127.0.0.1:7420`，SSE 要能穿过代理）、`build`（输出 `packages/web/dist`，
  生产时由 Server 托管：`/assets/*` 静态文件 + 其余路径返回 `index.html`）、`typecheck`、`test`（vitest，可以先只测纯逻辑）。
- **CSP 是 `default-src 'self'`**：不能有内联 `<script>`、不能 eval、不能加载外部字体/CDN。样式允许内联。
- PWA：只要 `manifest.webmanifest`（`start_url: "/"`、`display: standalone`）+ 图标，**不要 Service Worker**。
- 移动端优先（iPhone 宽度），桌面宽屏时可以左右分栏。中文界面。

## 必须做到（验收清单）

认证
- [ ] 启动先调 `GET /api/me`；401 显示登录页（可粘贴 token）。地址是 `/login#token=…` 时自动 `POST /api/login` 登录，成功后用 `history.replaceState` 清掉 fragment。
- [ ] 所有写请求带 `Content-Type: application/json`（无请求体的可以不带），依赖 cookie（`credentials: 'same-origin'`），不要把 token 存进 localStorage。
- [ ] 任何接口返回 401 → 回登录页；SSE 出错时先查 `/api/me`，401 就关闭 EventSource 回登录页，否则退避重连。

实时与一致性（8.3「断线恢复」，按顺序）
- [ ] SSE 只处理默认 message 帧，`data` 是 `ServerEvent`。
- [ ] 重连后：收到 `hello` → 先缓存后续事件 → 重新拉 bots / chats / approvals（approvals 整体替换）→ 当前会话调 `sync?afterRev=<上次接口返回的 rev>` → 再应用缓存的事件。
- [ ] Bot / Chat / Approval / Machine 按 `ver` 合并、Message 按 `rev` 合并，大的赢；已加载窗口之外的旧消息更新忽略。

会话列表
- [ ] bot 名、状态点（idle/done 绿、working 动画、blocked 橙、error 红、stopped 灰、starting 灰色动画）、机器断线标识、lastMessage、未读数。
- [ ] 顶部有审批收件箱入口，带待处理数角标。

聊天页
- [ ] 消息分 user / bot / system(notice) 三种样式；向上滚动用 `beforeSeq` 分页。
- [ ] 用户消息显示投递状态：queued（排队中，说明原因：机器断线 / bot 在审批 / 未启动）、delivered 写「已送入终端」、failed / unknown 显示 `deliveryNote` 和「重试」（重试 = 用新 clientId 重发正文，要用户点）。
- [ ] 发送用 `clientId`（`crypto.randomUUID()`）；网络失败不自动重发。
- [ ] 顶部：bot 状态（working 显示 `status.msg`）、所在机器、「看屏幕」抽屉（`GET /api/bots/:id/screen`，等宽、可横向滚动、手动刷新）、「打断」、「启动 / 停止」。
- [ ] blocked 时顶部出现醒目的「需要你审批」，点了跳到对应卡片（审批卡片也可以内嵌在聊天里显示）。
- [ ] 打开会话、滚到底部时调 `POST /api/chats/:id/read {throughSeq}`。

审批卡片（4.5「卡片内容」）
- [ ] 显示：`source`（如 from the backend agent）、`title`、`body`、`command`（等宽，默认 6 行可展开，横向滚动，**必须能看全**）、`explanation` 高亮、`riskTags` 红色标签。
- [ ] 选项按钮；有 `warning` 的选项旁显示警告；`allowsNote` 的选项旁有「拒绝并说明」输入框（提交 `{optionId, note}`）。
- [ ] `kind=unknown`：显示 `screen` 原文 + 兜底键按钮；`kind=auth`：只显示说明，没有按钮。
- [ ] 提交后按返回的 `state` 显示 resolved / expired（「提示框已经变了」）/ failed；409 `APPROVAL_STALE` 时刷新列表。

新建 bot
- [ ] 表单：id（`/^[a-z0-9][a-z0-9-]{0,26}$/`，前端也校验）、名字、角色、人设、机器（来自 `/api/machines`，`local: true` 的提交 `machine: null`）、cwd（绝对路径）、permissionMode（默认 default；选 bypass 时醒目警告「会跳过 Agent 自己的所有审批」）。
- [ ] 显示后端返回的错误信息（`error.message`）。

安全（7.4）
- [ ] Markdown 渲染**禁用原始 HTML**，链接只放行 `http:` / `https:` / `mailto:`，外链 `target="_blank" rel="noopener noreferrer"`。`/fake long` 里的 `<script>` 和 `javascript:` 链接必须无效。
- [ ] bot 消息里的任何内容都不能渲染成会执行操作的按钮。

## 怎么交付

- 只改 `packages/web/`（以及根 `package.json` 里加 `dev:web` 之类的脚本，可以）。**不要 git commit**，不要动 `.crew/` 以外的本机配置。
- 如果发现契约不够用或后端有 bug：**不要改后端**，写进 `packages/web/CONTRACT_NOTES.md`（问题、复现、你希望的改法），继续用变通办法做下去。
- 完成后：`pnpm --filter @crew/web typecheck && pnpm --filter @crew/web build` 必须通过；用浏览器在 375px 宽和桌面宽度各走一遍验收清单。
- 最后在 `packages/web/README.md` 写：怎么跑、目录结构、验收清单逐项的结果（做到 / 没做到及原因）。
