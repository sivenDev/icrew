# P2b Web 界面交付报告

## 一、完成情况

已完成 `docs/tasks/p2b-web.md` 要求的全部 `packages/web` 改动，未修改 `packages/shared`、`packages/server`、`packages/cli`：

### 1. 既有类型错误修复
- [packages/web/src/lib/mentions.test.ts](file:///Users/zhengxiwan/ide-workspace/icrew/packages/web/src/lib/mentions.test.ts)、[packages/web/src/lib/store.test.ts](file:///Users/zhengxiwan/ide-workspace/icrew/packages/web/src/lib/store.test.ts)：给测试构造的 `Bot` 补齐 `relayEnabled` 字段。

### 2. 新建 Bot / Agent 标记 / Bot 资料
- **新建 Bot 支持选择 Agent 与权限联动**（[CreateBotModal.tsx](file:///Users/zhengxiwan/ide-workspace/icrew/packages/web/src/components/CreateBotModal.tsx)、[format.ts](file:///Users/zhengxiwan/ide-workspace/icrew/packages/web/src/lib/format.ts)）：
  - 新增 `Claude` / `Codex` 选择项并随 `createBot` 提交 `agent`。
  - 通过 `getPermissionOptionsForAgent` / `normalizePermissionModeForAgent` 联动权限模式：选 `Codex` 时仅显示 `default` / `bypass`（隐藏 `acceptEdits`），从 `Claude (acceptEdits)` 切到 `Codex` 时自动重置为 `default`。
- **Agent 标记**（[AgentBadge.tsx](file:///Users/zhengxiwan/ide-workspace/icrew/packages/web/src/components/AgentBadge.tsx)）：
  - 在侧边栏会话列表（[Sidebar.tsx](file:///Users/zhengxiwan/ide-workspace/icrew/packages/web/src/components/Sidebar.tsx)）、DM 顶栏与群成员条（[ChatView.tsx](file:///Users/zhengxiwan/ide-workspace/icrew/packages/web/src/components/ChatView.tsx)）、消息发送者头（[MessageItem.tsx](file:///Users/zhengxiwan/ide-workspace/icrew/packages/web/src/components/MessageItem.tsx)）、建群/群设置成员列表（[CreateRoomModal.tsx](file:///Users/zhengxiwan/ide-workspace/icrew/packages/web/src/components/CreateRoomModal.tsx)、[RoomDetailDrawer.tsx](file:///Users/zhengxiwan/ide-workspace/icrew/packages/web/src/components/RoomDetailDrawer.tsx)）及审批卡片（[ApprovalCard.tsx](file:///Users/zhengxiwan/ide-workspace/icrew/packages/web/src/components/ApprovalCard.tsx)）展示 `Codex` 角标（Claude 默认不标）。
- **Bot 资料抽屉**（[BotDetailDrawer.tsx](file:///Users/zhengxiwan/ide-workspace/icrew/packages/web/src/components/BotDetailDrawer.tsx)）：
  - 只读信息区展示 `Agent`（`Claude` / `Codex`）。
  - `relayEnabled === false` 时显示提示「重启以启用 bot 互发消息」（同时保留 `roomsEnabled === false` 的群聊重启提示）。

### 3. bot→bot 消息（`message.relay`）
- **渲染分支与样式**（[messages.ts](file:///Users/zhengxiwan/ide-workspace/icrew/packages/web/src/lib/messages.ts)、[MessageItem.tsx](file:///Users/zhengxiwan/ide-workspace/icrew/packages/web/src/components/MessageItem.tsx)）：
  - `classifyMessageRenderKind` 在用户/普通 bot 分支之前优先识别 `message.relay`，与用户消息和本 bot 消息视觉区分（左侧浅蓝卡片 + 发送者头像 + `来自 <发送者名字>（bot）` + 发送者 Codex 角标 + `bot 消息` 标签；`hop === 2` 额外显示 `回复` 标签）。
  - 正文复用 `<SafeMarkdown>` 安全渲染。
  - 完整展示投递状态（排队 / 发送中 / 已送达 / 投递失败 / 投递结果未知，展示 `deliveryNote` 提示），**不提供任何「重试」「再发一次」按钮**（`canRetry: false`）。
  - 会话列表最后一条预览与未读计数随 `chat.upsert` 正常更新。

### 4. ⌘K 搜索与跳转到消息
- **API 与请求竞态控制**（[api.ts](file:///Users/zhengxiwan/ide-workspace/icrew/packages/web/src/lib/api.ts)、[search.ts](file:///Users/zhengxiwan/ide-workspace/icrew/packages/web/src/lib/search.ts)）：
  - 新增 `api.search(q, limit, signal)` 接入 `GET /api/search?q=&limit=`。
  - `SearchRequestTracker` 按递增请求序号 + `AbortController` 管理搜索请求：空字符串不发请求并取消在途请求；旧请求后返回或报错一律丢弃。
  - `splitHighlightSegments` 通过纯字符串切分实现大小写不敏感高亮，不使用 `innerHTML`。
- **搜索面板**（[SearchModal.tsx](file:///Users/zhengxiwan/ide-workspace/icrew/packages/web/src/components/SearchModal.tsx)、[Sidebar.tsx](file:///Users/zhengxiwan/ide-workspace/icrew/packages/web/src/components/Sidebar.tsx)、[App.tsx](file:///Users/zhengxiwan/ide-workspace/icrew/packages/web/src/App.tsx)）：
  - 桌面 `⌘K` / `Ctrl+K` 全局打开/关闭；会话列表顶部放置搜索触发按钮（移动端与桌面端均可用）。
  - 支持 `Esc` 关闭、`↑` / `↓` 切换、`Enter` 打开；结果分「会话」「消息」两组，消息项显示会话名、发言人、时间与高亮 `snippet`。
- **跳转到消息**（[jump.ts](file:///Users/zhengxiwan/ide-workspace/icrew/packages/web/src/lib/jump.ts)、[CrewContext.tsx](file:///Users/zhengxiwan/ide-workspace/icrew/packages/web/src/context/CrewContext.tsx)、[ChatView.tsx](file:///Users/zhengxiwan/ide-workspace/icrew/packages/web/src/components/ChatView.tsx)）：
  - 维护带单调 `jumpId` 的跳转目标 `{ jumpId, chatId, messageId, seq }`，新跳转自动取消旧跳转（含 `AbortSignal` 与状态守卫）。
  - 定位期间（`loading` / `scrolling`）通过 `getJumpScrollGuards` 暂停吸底滚动、prepend 滚动补偿、自动标已读与滚顶自动加载；DOM 提交后 `scrollIntoView` 定位并高亮约 2 秒后恢复正常行为；跳转本身不将最新消息标成已读，直到用户之后主动滚到底。
  - 未加载会话由 `loadChatForJump` 接管首屏加载，并与 `loadChatInitial` 通过 `inFlightInitialRef` 串行协调，不并发；按 `beforeSeq` + `limit=200` 从尾部往前翻页直到包含目标 `seq`，保持窗口与最新消息连续并补一次 `sync` 覆盖 W2 窗口。
  - `chat.lastSeq - hit.seq > 2000` 时不翻页，直接打开最新页并提示「这条太久远，请往上翻查看」。
  - 目标被删/翻到头或遇到空页/非递减 `seq` 时安全终止并提示「找不到这条消息」，不死循环。

### 5. 验证结果
- `pnpm typecheck`：全仓通过（`packages/shared`、`packages/server`、`packages/web`、`packages/cli`）。
- `pnpm test`：全仓通过；其中 `packages/web` 共 7 个测试文件、37 条用例全部通过（新增 [search.test.ts](file:///Users/zhengxiwan/ide-workspace/icrew/packages/web/src/lib/search.test.ts)、[jump.test.ts](file:///Users/zhengxiwan/ide-workspace/icrew/packages/web/src/lib/jump.test.ts)、[messages.test.ts](file:///Users/zhengxiwan/ide-workspace/icrew/packages/web/src/lib/messages.test.ts) 与 [format.test.ts](file:///Users/zhengxiwan/ide-workspace/icrew/packages/web/src/lib/format.test.ts) 的 Codex 权限联动用例）。
- `pnpm build`：全仓构建成功（`vite build` 正常产出 `packages/web/dist`）。
- `pnpm dev:fake`（`127.0.0.1:7430`）浏览器实测：
  - 验证了侧边栏 `Coder` 的 `Codex` 角标、新建 Bot 时 `Claude (acceptEdits) → Codex` 权限联动与重置、`Coder` 资料抽屉显示 `Agent: Codex`、`/fake block` 渲染 Codex 权限卡片（标题「运行命令」、`环境：local`、命令块、理由、含附言输入框的选项）。
  - 验证了 `dm-fixer` 发送 `/fake message reviewer 帮我看看方案` 后，`dm-reviewer` 渲染 hop=1 `来自 Fixer（bot）` + `bot 消息` + `已送达`（无重试按钮），`dm-fixer` 渲染 hop=2 `来自 Reviewer（bot）` + `bot 消息` + `回复` + `已送达`（无重试按钮），以及 `/fake message fixer x` 的拒绝 notice。
  - 验证了 `⌘K` 打开搜索、关键词高亮、刷新后未加载会话跨会话跳转高亮（2 秒后自动清除），以及跳转到含未读消息的会话时未读数与 `readThroughSeq` 保持不变（`unread: 2 → 2`、`readThroughSeq: 3 → 3`）。

---

## 二、没做的和原因

无。`docs/tasks/p2b-web.md` 验收清单全部完成。

---

## 三、发现的契约问题与后端交叉评审记录

### 契约方面
未发现阻塞前端的破坏性契约问题；前后端在 `CreateBotRequest`、`Bot.relayEnabled`、`Message.relay`、`GET /api/search` 及 `GET /api/chats/:id/messages?beforeSeq=&limit=200` 上完全对齐。仅有一处注释过期：
1. **[packages/shared/src/models.ts](file:///Users/zhengxiwan/ide-workspace/icrew/packages/shared/src/models.ts#L191)**：`Message.delivery` 上方的 JSDoc 注释仍写着 `/** 只用于 user → bot */`，而 P2b 的 `Message.relay` 同样带有 `delivery`（第 201 行已说明），建议同步更新该注释以免后续误解。

### 后端 P2b 交叉评审（`crew.ts`、`relays.ts`、`codex-view.ts`、`crew.sh`）
1. **[packages/server/src/core/crew.ts](file:///Users/zhengxiwan/ide-workspace/icrew/packages/server/src/core/crew.ts#L1377-L1384)（建议修复：`runRelay` 发送明确失败时 `markStopped` 晚于 `finishRelay` 的 `pump`）**：
   - 当 `hc.send` 因 `finished` / `not_found` 失败（`outcome.delivery === 'failed'`）时，第 1380 行先调用 `await this.finishRelay(id, run, false)`，而 `finishRelay` 在清完标记、置 `rt.relay = null` 后会立刻调用 `this.pump(id)`（第 1405 行）；第 1382 行的 `this.markStopped(id)` 排在后面。
   - 若该 DM 队列里紧跟着还有下一条 `queued` 消息，`finishRelay` 里的 `pump(id)` 会看到 `rt.phase` 仍为 `'running'`，从而立刻尝试把下一条排队消息也往已退出的终端投递并导致其跟着 `failed`（而不是留在 `queued` 等重启后投递）。
   - 对比 `deliverOne`（第 884 行）：`deliverOne` 是在 `rt.sending = true` 期间先 `markStopped(id)`，再在 `.finally()` 里 `pump(id)`。建议把 `runRelay` 里 `outcome.delivery === 'failed'` 时的 `markStopped(id)` 提到 `finishRelay` 之前。
2. **[packages/server/src/approvals/codex-view.ts](file:///Users/zhengxiwan/ide-workspace/icrew/packages/server/src/approvals/codex-view.ts#L64-L65)（轻微边界情况：`Reason:` 缺省且命令文本中出现 `Reason:` 行）**：
   - 当前实现为 `reasonIdx = region.findIndex(Reason:)` 后，再要求 `cmdIdx` 满足 `i > reasonIdx`。如果 Codex 本身没有打印 `Reason:` 行，而多行命令正文里恰好有一行以 `Reason:` 开头，`cmdIdx` 会漏掉它前面的真实 `$ ` 命令开头（虽然第 78、80 行的兜底警告和第 83 行的全段 `riskTags` 扫描仍保证安全，不会静默放行）。建议先找第一个 `$ `（`cmdIdx`），仅在 `reasonIdx < cmdIdx` 时才把其识别为 `Reason:`。
3. **[packages/server/src/store/relays.ts](file:///Users/zhengxiwan/ide-workspace/icrew/packages/server/src/store/relays.ts)** 与 **[packages/cli/crew.sh](file:///Users/zhengxiwan/ide-workspace/icrew/packages/cli/crew.sh)**：
   - 账本原子重写、active 回合永久保留、30 天过期淘汰、去重与限流逻辑清晰；
   - `crew.sh` 的 `mkdir_private` 不对已有目录 `chmod`、`crew need` 临时文件落在自身 outbox 目录、relay 标记仅作用于 `type: message`、`crew whoami` 文件缺失返回非零退出码均符合 11.3–11.5 规格，未发现问题。
