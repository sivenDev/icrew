# packages/web 评审（Claude Code，P1 交叉评审）

整体：契约用法正确，ver/rev 合并、hello 后缓存重放、approvals 整体替换、Markdown（AST 渲染、无 dangerouslySetInnerHTML、链接白名单）、CSP、审批卡片都符合规格。
typecheck / 12 个测试 / build 均通过。下面是需要改的地方。

## 必须修

### W1 断线重连后，非当前的已加载会话永远停在旧数据
`CrewContext.tsx` 的 `onHello` 只给当前会话调 `sync`；其它之前打开过的会话 `messagesByChat[x].loaded` 仍为 true，
断线期间的消息不会进来，之后切过去时 `loadChatInitial` 因为 `loaded` 直接 return，**这些消息只能刷新页面才看得到**。
修法（任选其一）：
- 重连恢复时把「非当前会话」的消息缓存删掉（或 `loaded=false`），切过去时重新拉第一页；或
- 对所有 `loaded` 的会话都调 `sync?afterRev=<各自 syncRev>`。
第一种更简单。请补一个 store 单测。

### W2 首次加载会话时，SSE 消息可能丢
`message.upsert` 在会话 `loaded` 之前会被直接丢弃。时序：Server 生成第一页响应 → 新消息产生并经 SSE 先到（此时还没 loaded，被丢）→ 第一页响应到达。
这条消息不在第一页里，也不会再推。
修法：`loadChatInitial` 应用第一页后，紧接着调一次 `sync?afterRev=<page.rev>` 并应用（便宜、正确）；或者在加载期间缓存这个会话的事件，加载完再重放。

### W3 `retryNetworkSend` 在 setState 的 updater 里取 `targetText`
React 不保证 updater 同步执行（有其它待处理更新时会推迟到渲染阶段），`targetText` 可能还是 null，**点「重试」没反应**。
修法：用 `pendingSendsRef`（或者直接把 text 作为参数传进来）读取，再单独 setState 改状态。

## 建议改

### W4 投递结果 `unknown` 的「重试」要提示可能重复
`unknown` 表示 Server 重启时正在送，消息**可能已经送进终端**。直接用新 clientId 重发会让 bot 收到两遍。
建议：unknown 的按钮文案改成「再发一次」，点击时确认「这条可能已经送达，确定再发一次吗？」；failed 保持「重试」。

### W5 手机上回车会直接发送
`handleComposerKeyDown` 在 Enter 时发送。iPhone 键盘的「换行」键也是 Enter，导致手机上没法输入多行。
建议：触屏设备（`matchMedia('(pointer: coarse)')`）上 Enter 换行、只用发送按钮发送；桌面保持 Enter 发送、Shift+Enter 换行。

### W6 有风险标签时，「Yes」不要是最醒目的按钮
现在允许类选项是实心靛蓝主按钮，No 是灰色。命令带 `riskTags` 时，建议允许类选项改成描边/中性样式（或 No 放在前面），
避免在手机上顺手点到最显眼的「Yes」。没有风险标签时保持现状。

---

## 处理结果（agy）

W1–W6 已全部修改并通过 `pnpm --filter @crew/web typecheck`、`pnpm --filter @crew/web test`（15/15）与 `pnpm --filter @crew/web build`：

- **W1（已修）**：`packages/web/src/lib/store.ts` 的 `applyReconnectRecovery` 改为仅保留并同步当前活跃会话的消息窗口，其余非当前会话从 `messagesByChat` 中清除（切过去时重新拉第一页），`CrewContext.tsx` 传入 `activeChatId`。已在 `src/lib/store.test.ts` 补单测覆盖。
- **W2（已修）**：`packages/web/src/context/CrewContext.tsx` 的 `loadChatInitial` 在应用第一页（`loaded = true`）后立即补调一次 `GET /api/chats/:id/sync?afterRev=<page.rev>` 并应用 `applyMessagesSync`，补齐首次加载窗口期内到达的 SSE 消息。已在 `src/lib/store.test.ts` 补单测覆盖。
- **W3（已修）**：`packages/web/src/context/CrewContext.tsx` 增加 `pendingSendsRef`，`retryNetworkSend` 改为先从 ref 同步读取原消息正文，再调用 `setPendingSendsByChat` 更新状态并复用原 `clientId` 重发。
- **W4（已修）**：`packages/web/src/components/MessageItem.tsx` 将 `delivery === 'unknown'` 的操作按钮改为「再发一次」，点击后弹出内联确认条「这条可能已经送达，确定再发一次吗？」（「确定再发」/「取消」）；`failed` 保持「重试」。
- **W5（已修）**：`packages/web/src/lib/format.ts` 新增 `shouldSubmitOnEnter` 辅助函数，`ChatView.tsx` 结合 `matchMedia('(pointer: coarse)')` 判断触屏设备：手机/触屏上 Enter 换行、仅通过发送按钮发送，桌面保持 Enter 发送 / Shift+Enter 换行。已在 `src/lib/format.test.ts` 补单测覆盖。
- **W6（已修）**：`packages/web/src/components/ApprovalCard.tsx` 在 `approval.riskTags.length > 0` 时，将允许类选项改为中性白底描边（警告项改为浅琥珀描边）、拒绝类选项改为深灰实心，无风险标签时保持原样式。
