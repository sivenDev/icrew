# P2b Web 界面：Codex bot、bot 互发消息、⌘K 搜索（交给 agy）

后端（`packages/shared`、`packages/server`、`packages/cli`）已经由 Claude Code 实现并测过，**不要改它们**；有契约问题写在回复里，我来改。
你负责 `packages/web`。

## 先读

1. `docs/design.md` **第 11 节**（P2b 规格），重点：11.3 Codex bot（末尾「界面」）、11.4 末尾「界面」、11.6 ⌘K 搜索（含「跳转」）。
2. `packages/shared/src/models.ts`、`api.ts`，和 P2a 相比的变化：
   - `AgentKind` 多了 `'codex'`。`CreateBotRequest` 对 Codex 只接受 `permissionMode` = `default` / `bypass`（`acceptEdits` 返回 400 `VALIDATION`）。
   - `Bot.relayEnabled`：false 时 bot 不能收发 bot 消息（旧版本启动的），bot 资料里提示「重启以启用 bot 互发消息」。
   - `Message.relay?: {from: BotId, hop: 1|2}`：bot→bot 消息，出现在**目标 bot 的 DM** 里，`from` 是发送者（kind=bot，trust=bot），**带 `delivery`**（queued / sending / delivered / failed / unknown）。
   - 搜索：`API.search` = `GET /api/search?q=&limit=`（`SearchQuery`：q trim 后 1–100 字，limit 1–50 默认 20）→ `SearchResponse {chats: Chat[], messages: SearchHit[]}`；
     `SearchHit = {chatId, messageId, seq, ts, from, snippet}`，`snippet` 是纯文本（命中处前后约 60 字，可能带首尾 `…`）。
3. 现在 `pnpm typecheck` 在 web 有 2 个错误：`src/lib/mentions.test.ts`、`src/lib/store.test.ts` 里的测试 Bot 少 `relayEnabled`，先补上。

## 跑起来

```sh
rm -rf .crew/dev-fake   # 旧的 fake bot 是 v2 身份说明，relayEnabled=false；删掉重来
pnpm dev:fake           # http://127.0.0.1:7430，token dev
```

- 预置 `fixer`、`reviewer`（fake-remote）、`coder`（**Codex**）和「演示群」。
- **bot 互发消息**：在 `dm-fixer` 发 `/fake message reviewer 帮我看看方案` → fixer 执行了一次 `crew message reviewer …`。
  消息出现在 `dm-reviewer`（来自 Fixer），reviewer 处理后在自己的 DM 说一句，并回复 fixer 一次（出现在 `dm-fixer`，第 2 跳，不会再往回发）。
  发 `/fake message fixer x`（发给自己）或 `/fake message nobody x` 可以看到发送者 DM 里的拒绝提示（notice）。
- **Codex 审批卡片**：在 `dm-coder` 发 `/fake block` → 出现 Codex 样式的权限卡片（标题「运行命令」、`source`「环境：local」、命令块、理由、三个选项，第 3 个可附说明）。
- 搜索：随便发几条消息后搜正文里的词、bot 名字、群标题。

## 必须做到（验收清单）

新建 bot / bot 资料
- [ ] 新建 bot 可选 Agent：Claude / Codex。选 Codex 时权限只显示 default / bypass（切换到 Codex 时如果当前是 acceptEdits，改回 default）。
- [ ] bot 列表项和头像旁显示 agent 标记（例如小角标 `Codex`；Claude 可以不标）。bot 资料里显示 agent。
- [ ] `relayEnabled === false` 的 bot 在资料里提示「重启以启用 bot 互发消息」。

bot→bot 消息（`message.relay` 存在）
- [ ] 显示成「来自 <发送者名字>（bot）」样式，和用户消息、本 bot 自己的消息区分开（例如左侧带发送者头像 + 小标签「bot 消息」；hop=2 可以标「回复」）。
- [ ] 显示投递状态（排队 / 发送中 / 已送达 / 失败 / 未知，`deliveryNote` 作为提示）。**没有「重试」「再发一次」按钮**——重发会变成用户身份的消息，等于提权。
- [ ] 正文按 bot 消息同样的安全 Markdown 渲染。
- [ ] 会话列表的最后一条预览、未读计数照常（这些消息会触发 `chat.upsert`）。

⌘K 搜索
- [ ] 桌面 ⌘K / Ctrl+K 打开搜索面板；手机在会话列表顶部放搜索按钮。Esc 关闭，上下键选、回车打开。
- [ ] 输入防抖（~200ms）；q 为空不请求；新请求返回时丢弃旧请求的结果（按请求序号）。
- [ ] 结果分「会话」「消息」两组。消息项显示会话名、发言人、时间、`snippet`（命中词高亮，**纯文本渲染**，用切分字符串的方式高亮，不要 innerHTML）。
- [ ] 点会话 → 打开会话。点消息 → 跳转（下面）。

跳转到消息（11.6「跳转」，重点）
- [ ] 跳转状态 `{chatId, messageId, seq}`；新的跳转取消旧的。
- [ ] 定位期间**暂停**：吸底自动滚动、prepend 时的滚动补偿、自动标已读。DOM 提交后滚到目标并高亮约 2 秒，然后恢复正常行为；
      跳转本身**不把最新消息标成已读**（除非用户之后滚到底）。
- [ ] 会话未加载时，由跳转接管首屏加载（不要和 `loadChatInitial` 并发）。用 `chatMessages?beforeSeq=&limit=200` 从尾部往前翻页，直到窗口包含目标 seq，保持「窗口和最新消息连续」。
- [ ] `chat.lastSeq - hit.seq > 2000` 时不翻页：直接打开会话（最新页）并提示「这条太久远，请往上翻查看」。
- [ ] 目标消息已被删除/找不到（翻到头也没有）：提示「找不到这条消息」，不要死循环。

其他
- [ ] P1/P2a 的验收项不能退化。
- [ ] `pnpm typecheck`、`pnpm test`、`pnpm build` 通过；给新逻辑（搜索请求竞态、跳转翻页与暂停滚动/已读、relay 消息的渲染分支、Codex 权限选项联动）加 vitest。

## 交付

做完后在回复里列出：完成了哪些、没做的和原因、发现的契约问题。然后交叉评审（你看后端 P2b 实现：`packages/server/src/core/crew.ts` 里的转发回合、`store/relays.ts`、`approvals/codex-view.ts`、`packages/cli/crew.sh`；我看前端）。
