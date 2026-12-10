# P2a Web 界面：群聊（交给 agy）

后端（`packages/shared`、`packages/server`、`packages/cli`）已经由 Claude Code 实现并测过，**不要改它们**；有契约问题写在回复里，我来改。
你负责 `packages/web`。

## 先读

1. `docs/design.md` **第 10 节**（P2a 实现规格），重点：10.2 数据模型、10.3 API、10.7 决策卡片、10.9 审批归属与附言、10.11 界面要点。
2. `packages/shared/src/models.ts`、`api.ts`：契约。和 P1 相比的变化：
   - `Chat` 变成 `z.discriminatedUnion('kind', [DmChat, RoomChat])`。`RoomChat` 没有 `botId`，有 `goal`、`members`（0–6 个，可能为 0）、`cycle`、`dispatchedThroughSeq`、`pendingUserCount`。
     `ChatId` 现在是 `dm-…` 或 `room-<8 位 [a-z2-7]>`。
   - `RoomCycle`：`state`（running / stopping / superseding）、`round`（1–3）、`spoken`、`current`（`{botId, phase, since, waitUntil?}` 或 null，phase = waiting / sending / working / blocked / collecting）、
     `queue`、`results`（每个成员最近一个回合的结果：spoke / passed / busy / failed / timeout / unknown，带时间）。每次变化都会发完整的 `chat.upsert`（ver 递增），结束时 `cycle: null`。
   - `Bot.roomsEnabled`：false 的 bot 不能进群（API 返回 409 `BOT_OUTDATED`），界面灰掉并提示「重启这个 bot 以启用群聊」。
   - `Message` 新字段：`type` 多了 `'need'`；`mentions`（被 @ 的 botId）；`replyTo`（回答决策卡片 → need 消息 id；审批附言 → `approval:<id>`）；
     `need`（`{question, options, answer?: {option|null, text?, messageId, answeredAt}}`）；`redirectedFrom`（bot 退群后发往原群的消息转进了 DM，记原群 id）；
     `turn`（`{cycleId, turnId, current}`，current=false 是迟到/历史回合的消息）。**群里的用户消息没有 `delivery`**，不要显示投递状态。
   - 新错误码 `BOT_OUTDATED`（409）。
   - `API` 路径表里新增：`rooms`、`room(id)`、`roomStop`、`roomContinue`、`roomDiscardPending`、`needAnswer(chatId, messageId)`。
   - 请求：`CreateRoomRequest {title, goal?, members}`、`UpdateRoomRequest {title?, goal?, members?}`（members 1–6、不重复）、
     `AnswerNeedRequest {option?, text?, clientId}`（option 必须是卡片上的原文；没有 option 时 text 必填）→ `AnswerNeedResponse {answer, need}`。
3. 现在 `pnpm typecheck` 在 web 有 6 个错误（`chat.botId` 在联合类型上不存在、测试里的 Bot 少 `roomsEnabled`），先修这些。

## 跑起来

```sh
rm -rf .crew/dev-fake   # P1 时建的 fake bot 没有新版身份说明，不能进群；删掉重来
pnpm dev:fake
```

- **端口改了**：fake Server 现在是 `http://127.0.0.1:7430`（7420 被本机的正式服务占用）。请把 Vite 的代理目标从 7420 改成 7430。
- 启动后会预置 `fixer`、`reviewer` 和一个「演示群」（两人都在）。
- 群里发普通消息：fake bot 第 1 轮各说一句「收到」，之后 pass，讨论结束时有一条「讨论结束：…」的 notice。用 `@fixer` / `@reviewer` 控制谁说、谁先说。
- 群消息里带 `/need` → 第一个轮到的 bot 发一张决策卡片（三个选项），讨论停下等你回答；回答后提问的 bot 先说。
- 群消息里带 `/block` → 轮到的 bot 进入权限审批，卡片出现在**群里**；选「No」并写说明，说明只发给那个 bot（显示在群里，`replyTo: approval:<id>`），不会让大家重新讨论。
- 单聊里的 `/fake …` 指令照旧（例如先在 `dm-fixer` 发 `/fake block` 让 fixer 卡住，再在群里发消息，可以看到「Fixer 忙，消息已暂存」和「等待中」）。

## 必须做到（验收清单）

会话列表
- [ ] DM 和群混排（按最后消息时间）。群显示成员头像叠放（最多 3 个 + 数字）；讨论进行中显示正在发言的人（`cycle.current.botId`）。
- [ ] 新建群：标题、目标（可空）、勾选成员（1–6 个；`roomsEnabled=false` 的灰掉，提示「重启这个 bot 以启用群聊」）。409 `BOT_OUTDATED` 时把 message 显示出来。

群聊页
- [ ] 顶部成员条：每个成员的状态点（沿用 bot 状态）；`cycle.current` 的人高亮并显示阶段：等待中（有 `waitUntil` 时显示还要等多久）/ 思考中 / 等审批 / 整理中；
      `results` 里最近 30 秒内的 busy / failed / timeout / passed 短暂显示（跳过 / 忙 / 失败 / 超时）。
- [ ] 讨论进行中显示「第 N 轮」和「停止讨论」按钮（`POST roomStop`）；`superseding` 时显示「收到新消息，这轮结束后重新开始」；`stopping` 时显示「正在停止…」。
- [ ] `cycle === null && pendingUserCount > 0` 时显示「继续讨论」（`roomContinue`）和「不处理这些消息」（`roomDiscardPending`，确认框）。
- [ ] 输入框 @ 自动补全：输入 `@` 弹出成员（显示「名字 @id」）和「@全体」，选中插入 `@<id> `。消息里按 `mentions` 高亮被 @ 的成员（不要自己用正则猜）。
- [ ] bot 消息显示发言人（名字 + 头像）；`turn.current === false` 的消息可以加一个淡色标记「迟到」。
- [ ] 群里的用户消息不显示投递状态；审批附言（`replyTo` 以 `approval:` 开头）显示成「对 X 的审批说明」样式，带它自己的 `delivery`（sending / delivered / failed / unknown）。

决策卡片（`type === 'need'`，DM 和群都会有）
- [ ] 显示谁问的、问题、选项按钮、「其他回答」输入框。**按钮只来自 `need.options`**，正文里的任何内容都不能变成按钮。
- [ ] 点击 → `POST needAnswer`（带新的 `clientId`；网络重试用同一个 clientId）；用返回的 `{answer, need}` 立即更新两条消息（SSE 也会推）。
- [ ] 已回答：显示答案（`answer.option ?? answer.text`）和 `answeredAt`，按钮禁用；409 `APPROVAL_STALE` 提示「已经回答过了」并刷新。
- [ ] 回答消息（`replyTo` 指向 need）显示成「回答了 X 的问题」样式。

审批
- [ ] 审批卡片可能出现在群里（`approval.chatId` 是群）：标出是谁的审批（bot 名字）。收件箱跳转要能跳进群。
- [ ] 群被删除时卡片会挪到 bot 的 DM（`approval.upsert` 里 chatId 变了），收件箱跳转跟着变。

群设置
- [ ] 改标题 / 目标、增删成员（新加入的必须 `roomsEnabled`）、删除群（确认框；成功后 `chat.removed`，回到列表）。

其他
- [ ] DM 里 `redirectedFrom` 的 bot 消息标注「原本发往群：<群名或 id>」。
- [ ] P1 的验收项不能退化（断线恢复、按 ver/rev 合并、XSS、CSP、移动端）。
- [ ] `pnpm typecheck`、`pnpm test`、`pnpm build` 通过；给新逻辑（会话联合类型的合并、@ 补全、决策卡片状态）加 vitest。

## 交付

做完后在回复里列出：完成了哪些、没做的和原因、发现的契约问题。然后我们交叉评审（你看后端群聊实现，我看前端）。
