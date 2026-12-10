# @crew/web

Crew 的 Web/PWA 客户端（P1 单聊 + P2a 群聊；React + Vite + TypeScript strict + Tailwind CSS）。

## 怎么跑

在仓库根目录执行：

```sh
# 1. 安装依赖
pnpm install

# 2. 启动 Fake 后端（http://127.0.0.1:7430，登录 token 为 dev，预置 fixer / reviewer / 演示群）
pnpm dev:fake

# 3. 另开终端启动前端开发服务器（http://localhost:5173，代理 /api 和 /bot 到 127.0.0.1:7430）
pnpm --filter @crew/web dev
```

生产构建与检查：

```sh
pnpm --filter @crew/web typecheck   # TypeScript 严格类型检查
pnpm --filter @crew/web test        # Vitest 单元测试（合并/断线恢复、@补全与高亮、Markdown 安全、表单校验）
pnpm --filter @crew/web build       # 构建产物到 packages/web/dist（由 Server 直接托管）
```

> 生产构建完成后，直接访问 `http://127.0.0.1:7430`（或 `/login#token=dev`）即可由 Crew Server 托管静态资源和 SPA 路由；在开发模式下访问 `http://localhost:5173`（或 `http://localhost:5173/login#token=dev`），Vite 会将 `/api`（含 SSE）和 `/bot` 代理至后端。

## 目录结构

```
packages/web/
  index.html                  # HTML 入口（无内联脚本、无外部字体/CDN，严格遵守 CSP）
  vite.config.ts              # Vite 配置（端口 5173，/api & /bot 代理，SSE 透传）
  tsconfig.json               # 继承仓库根 tsconfig.base.json（strict）
  public/
    manifest.webmanifest      # PWA 清单（start_url: "/"，display: "standalone"，无 Service Worker）
    icon.svg                  # 矢量图标
    icon-192.png              # 192×192 PWA / Apple Touch 图标
    icon-512.png              # 512×512 PWA 图标
  src/
    main.tsx                  # 应用挂载入口
    App.tsx                   # 认证门控、移动端单栏 / 桌面端左右分栏布局
    index.css                 # Tailwind CSS 与基础滚动/安全区样式
    context/
      CrewContext.tsx         # 认证引导、SSE 生命周期、状态同步与 API 动作封装
    lib/
      api.ts                  # Typed fetch 封装（same-origin cookie、JSON 头、全局 401 处理）
      store.ts                # 纯状态归约：ver/rev 合并、窗口外旧消息忽略、8.3 断线恢复
      sse.ts                  # EventSource 管理：hello 缓存、出错查 /api/me、指数退避重连
      markdown.ts             # 链接协议白名单校验（http/https/mailto）与 marked 词法解析
      format.ts               # 状态文案、排队原因、表单校验、/login#token= 解析
      *.test.ts               # Vitest 单元测试
    components/
      LoginView.tsx           # 登录页（支持粘贴 token 与自动登录错误提示）
      Sidebar.tsx             # 会话列表、审批收件箱入口（含待处理角标）、新建按钮、登出
      ChatView.tsx            # 聊天页（头部状态/机器/看屏幕/打断/启停、阻塞横幅、分页、内嵌审批、输入框）
      MessageItem.tsx         # user / bot / system(notice) 样式与投递状态/重试
      SafeMarkdown.tsx        # 基于 AST 的纯 React Markdown 渲染（禁原始 HTML、禁危险链接、无按钮）
      ApprovalCard.tsx        # 4.5 完整审批卡片（source/command/explanation/riskTags/warning/allowsNote/unknown/auth）
      ApprovalInbox.tsx       # 审批收件箱视图
      ScreenDrawer.tsx        # 终端屏幕抽屉（等宽、横向滚动、手动刷新）
      CreateBotModal.tsx      # 新建 Bot 表单（含 ID/cwd 校验、机器映射、bypass 高危警告）
      BotDetailDrawer.tsx     # 查看/编辑 Bot（name/role/persona）与删除确认
      StatusDot.tsx           # 各 BotState 对应状态指示点
```

## 验收清单自检结果

> 已通过 `pnpm --filter @crew/web typecheck`、`pnpm --filter @crew/web test`（12/12 通过）、`pnpm --filter @crew/web build`，并在真实浏览器中分别以 **桌面宽度（1280×820，Server 托管 `dist`）** 与 **手机宽度（375×812，Vite 5173 代理）** 逐项实测。

### 认证
- [x] **做到**：启动先调 `GET /api/me`；401 显示登录页（可粘贴 token）。地址为 `/login#token=…` 时自动 `POST /api/login`，成功后通过 `history.replaceState` 清除路径和 fragment（失败时同样清除 fragment 避免令牌残留）。
- [x] **做到**：有请求体的写请求均携带 `Content-Type: application/json`，无请求体接口（`logout`/`start`/`stop`/`interrupt`/`DELETE`）不发 body；统一使用 `credentials: 'same-origin'`，不在 `localStorage` / `sessionStorage` 存储 token（实测 `localStorage` 为空）。
- [x] **做到**：任意接口返回 401 自动关闭 EventSource、清空内存态并回到登录页；SSE `onerror` 时先关闭连接并探测 `GET /api/me`，401 回登录页，否则指数退避重连。

### 实时与一致性（8.3 断线恢复）
- [x] **做到**：SSE 仅监听默认 `message` 帧，按 `@crew/shared` 的 `ServerEvent` schema 校验解析。
- [x] **做到**：收到 `hello` 后先缓存后续 SSE 事件 → 并行拉取 `/api/bots`、`/api/chats`、`/api/approvals`（整体替换）、`/api/machines` 及当前已加载会话的 `sync?afterRev=<上次接口返回的 rev>` → 再按到达顺序重放缓存事件（单测 + 浏览器实测通过）。
- [x] **做到**：Bot / Chat / Approval / Machine 按 `ver` 合并，Message 按 `rev` 合并（大的赢）；`syncRev` 仅由 `/messages` 与 `/sync` 响应推进；已加载窗口之外（`hasMore=true` 且 `seq < minLoadedSeq`）的旧消息更新直接忽略（单测覆盖）。

### 会话列表
- [x] **做到**：展示 bot 名、状态点（idle/done 绿、working 绿色动画、blocked 橙色动画、error 红、stopped 灰、starting 灰色动画）、机器断线标识（`断线` 标签）、`lastMessage` 预览、未读数角标。
- [x] **做到**：顶部固定「审批收件箱」入口，带待处理数（`pending` + `resolving`）实时角标。

### 聊天页
- [x] **做到**：消息明确区分 `user`（右侧气泡）、`bot`（左侧 Markdown 卡片）、`system(notice)`（居中提示胶囊）；向上滚动或点击「加载更早消息」使用 `beforeSeq` 分页并保持滚动位置。
- [x] **做到**：用户消息展示投递状态：`queued` 结合 bot 状态说明原因（机器断线 / bot 在审批 / 未启动 / 启动中），`delivered` 显示「已送入终端」，`failed` / `unknown` 显示 `deliveryNote` 及用户手动点击的「重试」（用新 `clientId` 重发正文）。
- [x] **做到**：发送使用 `crypto.randomUUID()` 作为 `clientId`；网络失败不自动重发，保留失败气泡供用户手动点击「重试」（复用同一 `clientId` 幂等重试）。
- [x] **做到**：顶部显示 bot 状态（`working` 时展示 `status.msg`）、所在机器、「看屏幕」抽屉（`GET /api/bots/:id/screen`，等宽、横向滚动、手动刷新）、「打断」、「启动 / 停止」以及 Bot 资料编辑/删除抽屉。
- [x] **做到**：`blocked` 时顶部出现醒目橙色横幅「需要你审批」，点击跳转到聊天内嵌的审批卡片（或审批收件箱）。
- [x] **做到**：打开会话及滚动到底部时调用 `POST /api/chats/:id/read { throughSeq }`（带去重防重复请求）。

### 审批卡片（4.5）
- [x] **做到**：完整展示 `source`（如 `from the backend agent`）、`title`、`body`、`command`（等宽、默认 6 行可展开/收起、横向滚动确保看全）、`explanation` 醒目高亮、`riskTags` 红色标签。
- [x] **做到**：展示全部选项按钮；带 `warning` 的选项下方显示风险警告；带 `allowsNote` 的选项附带「拒绝并说明」输入框并提交 `{ optionId, note }`（实测已通过）。
- [x] **做到**：`kind=unknown` 展示 `screen` 原文 + 兜底键按钮；`kind=auth` 仅展示登录说明，不提供操作按钮。
- [x] **做到**：提交后按返回 `state` 展示 `resolved`（已处理）、`expired`（提示框已经变了）、`failed`（操作失败，请去看屏幕）；409 `APPROVAL_STALE` 时自动刷新 `/api/approvals`。

### 新建 Bot
- [x] **做到**：表单含 `id`（前端校验 `/^[a-z0-9][a-z0-9-]{0,26}$/`）、显示名称、角色、人设、执行机器（来自 `/api/machines`，`local: true` 提交 `machine: null`）、`cwd`（绝对路径校验）、`permissionMode`（默认 `default`，选 `bypass` 时醒目警告「会跳过 Agent 自己的所有审批」）。
- [x] **做到**：后端错误（如重复 ID 409、机器离线 503）直接显示 `error.message`。

### 安全与技术要求（7.4）
- [x] **做到**：`SafeMarkdown` 直接基于 `marked.lexer` 的 AST 渲染纯 React 元素（零 `dangerouslySetInnerHTML`），禁用原始 HTML，链接仅放行 `http:` / `https:` / `mailto:`，外链均带 `target="_blank" rel="noopener noreferrer"`；实测 `/fake long` 中 `javascript:alert(1)` 不可点且不是 `<a>`，`<script>alert('xss')</script>` 仅作为普通文本显示无 `<script>` 节点，bot 消息中无任何可执行操作按钮。
- [x] **做到**：严格满足 CSP `default-src 'self'`（无内联 `<script>`、无 `eval`、无外部字体/CDN），PWA 仅含 `manifest.webmanifest` 与图标，未注册 Service Worker。
