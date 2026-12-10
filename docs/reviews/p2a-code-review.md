# P2a 代码交叉评审

## agy 评审后端（原文）


评审范围：`commit b23ee10` + 工作区 `noteTo` / `FakeHerdr` 增量改动，对照 `docs/design.md` 第 10 节（第四轮定稿）。  
重点核查：`packages/server/src/core/rooms.ts`、`packages/server/src/core/crew.ts`、`packages/server/src/store/chats.ts`、`packages/server/src/core/outbox.ts`、`packages/server/src/core/prompts.ts`、`packages/cli/crew.sh`（只读评审，未修改任何后端/共享/CLI 文件）。

总体评价：群聊核心架构（`RoomScheduler` + 单终端 FIFO 调度器 + `Occupancy` + `turn` marker + `inflight` 水位 + JSON 转义防注入 + `formerMembers` 重定向）设计清晰，整体与第 10 节规格高度一致；`noteTo` 增量改动干净、语义正确。但在**终端占用与调度器边界条件、审批附言并发、重启/断线恢复、以及回合异步收尾**上存在若干真实 bug，列出如下。

---

### 一、必须修（8 条）

#### B1（高｜死锁 / 头阻塞｜违反 10.5）：`canDeliver()` 仍拒绝 `rt.status === null`，导致回合结束后 DM 投递卡死并阻塞整个群租约队列

- **位置**：`packages/server/src/core/crew.ts:692-700`、`722-734`（对照 `canLease:703-711`、`toBot:1462`、`docs/design.md:707-708`）
- **根因**：
  `canLease()`（709–710 行）和 `toBot()`（1462 行）都已经适配了真实 `hc` 事件序列 `done → turn(done) → status: null`，将 `rt.status === null` 视为空闲可准入。但 `canDeliver()` 第 698 行仍是 P1 旧逻辑：
  ```ts
  if (!rt.status || rt.status.state === 'blocked') return false;
  ```
- **触发场景**：
  1. 真实终端结束一次群回合或 DM 回合后，Claude 状态变为 `null`（前端显示绿点「空闲」）。
  2. 用户在 DM 里发一条消息，`pump()` 命中第 724–725 行 `if (!this.canDeliver(id)) return;`，直接返回；消息永久停在 `queued`。
  3. **连锁头阻塞**：紧接着某个群向这个 bot 申请群回合租约（`req.at >= Date.parse(dm.ts)`）。`pump()` 每次进入都因为 FIFO 队头是那条 `queued` DM 而先走 724 行，因 `canDeliver` 返回 `false` 直接 `return`，**后面的 `leaseQueue` 永远拿不到租约**，直到有外部事件让 `rt.status` 变成非 `null`（如超时/重启）。
- **后果**：真机环境下 DM 发送后卡死，且同一 bot 的所有群讨论全部被头阻塞饿死（直到 `waitTimeoutMs` 10 分钟后超时跳过）。
- **建议修法**：
  按 10.5 规格将 `canDeliver()` 第 698 行改为仅拒绝 `blocked`（或与 `canLease` 一致允许 `rt.status === null`）：
  ```ts
  if (rt.status?.state === 'blocked') return false;
  ```

---

#### B2（高｜竞态 / 并发发送 & 占用误释放｜违反 10.5 / 10.9）：审批附言 `resolveWithNote` / `sendApprovalNote` 存在三处并发与占用状态漏洞

- **位置**：`packages/server/src/core/crew.ts:374-376`、`514-565`、`799-803`（对照 `docs/design.md:711, 822-826`）
- **触发场景与后果**：
  1. **删群迁移后的审批附言与正在进行的 DM / 其他群回合并发发送**：
     - 群 A 中 bot 触发审批（`controlApprovals.add(a.id)`），用户随后删除群 A（`deleteRoom:374-376` 把审批改挂到 DM，并 `onRoomDeleted` 释放了群 A 的回合租约）。
     - 在用户处理这张审批卡前，用户解除了终端阻塞或调度器启动了该 bot 的一条 DM `deliverOne`（`rt.sending = true`）或另一个群 B 的回合租约（`rt.lease`）。
     - 此时用户对那张迁移后的审批点击「拒绝并说明」→ `resolveWithNote` 只做 `rt.frozen++`（第 518 行），`frozen` 仅阻止 `pump()` 启动**新**任务，不等待/不检查已存在的 `rt.sending` 或其他群的 `rt.lease`，随后第 552 行直接对终端调用 `hc.send(terminal, approvalNotePrompt(...))`，**直接撞在群 B 回合或 DM 发送上**（且群 B 回合标记还在，bot 对附言的回复还可能串进群 B）。
  2. **群回合中附言发送结果 `unknown` 时，提前解除终端占用**：
     - 群回合进行中，`rt.occ` 已存在（`baseline = 5`）。用户点击「拒绝并说明」，第 520 行设 `occ.awaitingNote = true`。
     - 在 `approvals.resolve`（`hc.keys`）执行期间，终端响应 No 结束了上一轮，`rt.turn` 从 `5` 升到 `6`（因 `awaitingNote = true` 暂未释放占用）。
     - 接着进入 `sendApprovalNote:549`：`const occ = this.occupy(a.botId, rt, terminal, rt.turn);`。
     - 查看 `occupy()`（800–802 行）：当 `rt.occ && rt.occ.terminal === terminal` 时直接返回旧 `rt.occ`，**没有更新 `occ.baseline`**（仍是 `5`！）。
     - 随后第 552 行 `hc.send(note)` 抛出 `disconnected` 或 `timeout`（`delivery: 'unknown'`），第 553 行未执行。
     - 退出到 `resolveWithNote` 的 `finally`（529–531 行）：清掉 `occ.awaitingNote = false` 并调用 `this.checkOcc(pre.botId)` → `checkOcc` 看到 `rt.turn (6) > occ.baseline (5)` → **立刻判定 `turn` 结束并释放占用**！违反 10.5「发送结果未知（`unknown`）必须保守算作占用、`baselineTurn` 取发送前缓存的 turn」。
  3. **无前置 `occ` 时附言明确失败未释放新建的占用**：
     - 审批来自超时后的群回合或删群迁移（进入 `sendApprovalNote` 时 `rt.occ === null`）。第 549 行新建了 `occ` 并持久化 `lastSend`，随后第 552 行 `hc.send` 明确失败（`definite`：`blocked`/`not_found`/`status_mismatch` 等），`catch` 分支没有像 `deliverOne:776` 那样释放新建的 `occ`，导致终端被空锁 60 秒。
- **建议修法**：
  1. 在 `sendApprovalNote:549` 发送前记录 `const hadOcc = !!(rt.occ && rt.occ.terminal === terminal)`，并**在 `hc.send` 之前**把 `occ.baseline = Math.max(occ.baseline, rt.turn)`（同时写入 `lastSend`），这样 `hc.send` 抛 `unknown` 时不会因按键期间已递增的 `rt.turn` 提前释放占用。
  2. 当 `!hadOcc && definite` 时，在 `catch` 中释放本次新建的 `occ`（`if (rt.occ === occ) this.releaseOcc(a.botId, 'quiet')`）。
  3. 对已脱离当前回合租约的 `controlApprovals`（如删群迁移后 `rt.lease && rt.lease.roomId !== a.chatId`，或 `rt.sending` 为真），应避免在别人持有 `lease`/`sending` 时硬插 `hc.send`（例如把迁移后的附言排进调度器/等待无并发占用，或在 `resolveApproval` 时仅在审批仍属于当前活跃群或终端空闲时走即时路径）。

---

#### B3（高｜永久死锁｜断线重连 / 重启恢复）：`applyTerminal()` 不更新 `rt.turnState`，叠加 `checkOcc()` 的 `rt.turn <= o.baseline` 条件可导致终端占用永久无法释放

- **位置**：`packages/server/src/core/crew.ts:830-845`、`1140-1148`、`1308-1317`、`1359-1365`（对照 `docs/design.md:706-712`）
- **根因**：
  1. `checkOcc()` 第 838 行要求 `rt.turnState !== 'working' && rt.turnState !== 'blocked'` 才能通过 `turn` 解除占用；第 844 行的 60 秒安静兜底又额外限定了 `&& rt.turn <= o.baseline`：
     ```ts
     if (rt.turn > o.baseline && !busy && rt.turnState !== 'working' && rt.turnState !== 'blocked') return this.releaseOcc(id, 'turn');
     ...
     else if (Date.now() - o.quietSince >= this.t.quietMs && rt.turn <= o.baseline) this.releaseOcc(id, 'quiet');
     ```
  2. `applyTerminal()`（1308–1317 行）在收到重连 `snapshot`（或 `missed` 快照）更新 `rt.turn` 与 `rt.status` 时，**从未更新或清空 `rt.turnState`**；`markStopped()`（1359–1365 行）同样未重置 `rt.turnState`（与 `rt.turn`）。
- **触发场景**：
  - 终端发送提示后 `o.baseline = 5`，期间收到过 `turn` 事件带有 `state: 'working'`（或 `state: 'blocked'`），使 `rt.turnState = 'working'`。
  - 随后事件流短暂断开（`stream_down` 或 `missed`），断线期间该回合结束（`t.turn` 变为 `6`，`t.status.state` 变为 `'done'`/`'idle'`，但结束时的 `turn(done)` 事件在断线期间丢失）。
  - 事件流重连发来 `snapshot` → `applyTerminal` 把 `rt.turn` 更新为 `6`、`rt.status` 更新为 `done`，但 `rt.turnState` **仍残留为 `'working'`**！
  - 此时 `checkOcc()`：
    - 第 838 行：因 `rt.turnState === 'working'` 为假，**不解除**；
    - 第 844 行：因 `rt.turn (6) <= o.baseline (5)` 为假，**60 秒安静兜底也永远不触发**！
- **后果**：`rt.occ` 进入**永久死锁**，60 秒安全网完全失效，该 bot 再也无法接任何群回合（只能手动停止重启，甚至重启如果没在 `markStopped` 清 `rt.turnState` 还会污染下一个终端的首次判断）。
- **建议修法**：
  1. `applyTerminal()` 中当终端切换或 `t.turn > rt.turn`（说明跳过了至少一个 `turn` 事件）时，把 `rt.turnState` 重置为 `t.status?.state ?? null`；`markStopped()` 中重置 `rt.turn = 0; rt.turnState = null;`。
  2. `checkOcc()` 第 844 行的 60 秒安全兜底去掉 `&& rt.turn <= o.baseline`：只要事件流在线且连续 60 秒 `!busy`，无论 `rt.turn` 与 `baseline` 关系如何都应允许兜底解除占用（或区分 `turn > baseline` 时给 `'turn'`）。

---

#### B4（高｜重复投递 & 误释放占用｜违反 7.3 / 10.5）：`deliverOne()` 对 `HcError('timeout')` 自动重试 DM，且失败时可能误释放前一条 DM 的占用

- **位置**：`packages/server/src/core/crew.ts:754-787`（对照 `sendTurn:934-939`）
- **触发场景与后果**：
  1. **超时自动重发（重复执行）**：
     `RealHerdr.send` 超时（90s）会抛出 `HcError('timeout')`，此时消息可能已经被终端接收并执行。第 776 行自己也判断了 `kind !== 'timeout'`（承认不能释放占用），但第 771 行却将 `timeout` 归类为 `outcome = { delivery: 'queued' }`，第 784 行 3 秒后调 `retryLater()` **自动重发这条 DM**！而群回合 `sendTurn()`（934–939 行）明确将 `timeout` 归为 `unknown` 不重发。
  2. **第二条 DM 失败误杀第一条 DM 的 `occ`**：
     DM 允许在 `working` 状态继续发下一条。假设 DM #1 已送出正在执行，`rt.occ` 存在（`baseline = 5`）。此时用户发 DM #2，`deliverOne` 第 760 行调 `occupy()` 复用了 DM #1 的 `rt.occ`。若此时 `hc.send` 因刚进入 `blocked` 或 `status_mismatch` 失败，第 776 行直接执行 `this.releaseOcc(id, 'quiet')`，**把仍在执行的 DM #1 的终端占用清掉了**。若随后 `status` 短暂变成 `null`/空闲，群回合会在 DM #1 尚未结束时提前抢占终端。
- **建议修法**：
  1. 第 771 行移除 `|| kind === 'timeout'`，让 `timeout` 走第 774 行 `delivery: 'unknown'`，不自动重发。
  2. 在 `deliverOne:760` 之前记录 `const hadOcc = !!(rt.occ && rt.occ.terminal === term)`；仅当 `!hadOcc` 时，776 行的确定性失败才调用 `releaseOcc` 释放本次新建的占用。

---

#### B5（中高｜重启恢复 bug）：`adopt()` 在 `rt.phase = 'running'` 之前调用 `applyTerminal()`，重启接回 `working` 终端时 `workingTimer` 永远不会启动

- **位置**：`packages/server/src/core/crew.ts:1320-1335`、`1349-1357`
- **根因**：
  `adopt()` 只在 `rt.phase === 'stopped'` 时调用（1225 行）。但 `adopt()` 的顺序是：
  ```ts
  1323: this.applyTerminal(id, t);   // 内部调 syncWorkingTimer(id)
  1324: rt.phase = 'running';
  1325: rt.ready = true;
  ```
  而 `syncWorkingTimer()` 第 1351 行判断：
  ```ts
  if (rt.phase !== 'stopped' && rt.status?.state === 'working')
  ```
  执行 1323 行时 `rt.phase` 还是 `'stopped'`，因此 `workingTimer` 不会创建；1324 行改成 `'running'` 后再也没调 `syncWorkingTimer(id)`。
- **后果**：Server 重启时如果 bot 正在 `working`（长任务运行几分钟），接回后不会有每 10 秒一次的定时 outbox 拉取，中途进度消息只能等到整个回合结束或 60 秒 `sweep` 才能看到。
  此外，第 1329 行 `this.occupy(...)` 之后没有调 `this.checkOcc(id)`：若重启前发出的回合在重启期间已经 `done`（`t.turn > last.baseline` 且 `t.status.state === 'done'`），虽然马上可以解除占用，但 `kick(id)` 在 1333 行运行时 `rt.occ` 仍非空，必须白等下一次 `occTick`（最多 5 秒）才放行。
- **建议修法**：
  将 `rt.phase = 'running'; rt.ready = true;` 移到 `this.applyTerminal(id, t)` 之前（或在 `occupy` 之后显式补调 `this.syncWorkingTimer(id); this.checkOcc(id);`）。

---

#### B6（中高｜规格不符 & 20 分钟卡死｜违反 10.6 / 10.9）：远端机器离线未立即终止该机器上正在进行的群回合

- **位置**：`packages/server/src/core/crew.ts:830-845`、`1266-1277`（对照 `docs/design.md:760, 836`）
- **根因**：
  规格 10.6 / 10.9 明确要求：「机器断线：正在进行的回合 → `failed`，发 notice」。
  但在 `pollMachines()`（1266–1277 行）检测到远端机器 `m.online` 从 `true` 变为 `false` 时，只更新了 `this.machines` 和 `this.emitBot(b.id)`，**既没有对这台机器上正在运行回合的 bot 释放占用（`releaseOcc(id, 'gone')`），`checkOcc()`（834 行）也没有检查机器在线状态**。
- **触发场景与后果**：
  - 远端机器（如 `agent103`）上的 bot 正在执行群回合（`phase: working`，本机 `hc` 事件流仍然正常在线），`agent103` 突然掉线。
  - 若 `hc` 没有立即对远端终端发出 `lost` 事件（仅 `machine.list` 报告 `online: false`），`waitTurnEnd` 会一直等到 **20 分钟 `turnTimeoutMs`** 才以 `timeout` 结束（而非按规格迅速以 `failed` 跳过）；如果断线前瞬间状态刚好不是 `working`，甚至会在 60 秒后以 `quiet` → `passed` 结束！
- **建议修法**：
  1. 在 `pollMachines()` 检测到某台机器 `m.online` 变为 `false` 时，对所有 `b.machine === m.name` 且持有 `rt.occ` 的 bot 调用 `this.releaseOcc(b.id, 'gone')`（并 `notifyWaiters`）。
  2. 在 `checkOcc(id)` 第 834 行同样检查机器是否离线：`const b = this.bots.get(id); if (b?.machine && !this.machines.get(b.machine)?.online) return this.releaseOcc(id, 'gone');`。

---

#### B7（中高｜重启恢复规格不符｜违反 10.7）：决策卡片回答后，Server 重启再点「继续讨论」丢失「提问的 bot 排第一」

- **位置**：`packages/server/src/core/crew.ts:470-482`、`packages/server/src/core/rooms.ts:141-145, 353-384`、`packages/server/src/store/chats.ts:398-406`（对照 `docs/design.md:784`）
- **根因**：
  规格 10.7 明确规定：「群里回答消息就是一条待处理用户消息，按 10.6 开启讨论，**提问的 bot 排第一个（视为被 @）**；如果在开启讨论前崩溃，重启后由『继续讨论』接上」。
  当前实现中，「提问的 bot 排第一」仅通过内存参数 `this.rooms.onRequest(chatId, asker)` 传递（`crew.ts:478`），并没有持久化到回答消息本身（`chats.answerNeed:401` 写入了 `replyTo: needId`，但没有 `mentions`）。
- **触发场景与后果**：
  1. 群成员顺序为 `[fixer, reviewer]`，`reviewer` 发了决策卡片。
  2. 用户回答卡片，回答消息已落盘，但第一个回合提示发出前 Server 重启（或用户在讨论中断后点「继续讨论」）。
  3. 重启后用户点「继续讨论」→ `rooms.continue(roomId)` 调 `this.start(roomId)`（无 `firstBot`）→ `candidates()`（`rooms.ts:359-378`）只读 `m.mentions`，**完全不看 `m.replyTo` 指向的 `need` 卡片提问者** → 退化为全体成员按入群顺序，`fixer` 排在 `reviewer` 前面，且若群里只有 `reviewer` 该优先处理却被所有人轮一遍。
- **建议修法**：
  在 `rooms.ts` `candidates()` 遍历用户消息时（第 361–371 行），若消息有 `m.replyTo` 且 `askerOf(m.replyTo)` 存在且在 `allowed` 内，按「视为被 @」把该 `asker` 加入 `mentioned`（优先排在首位）；或者直接在 `chats.answerNeed` 写群回答消息时，当 `askerIn` 为真可一并推导（前者更干净，不改变前端 `@` 高亮展示，且对历史数据同样生效）。

---

#### B8（中高｜空指针崩溃竞态）：`rooms.ts` `turn()` 在异步 `setTurnMarker`/`setInflight` 之后未复核群和成员/bot 存在，`prompt()` 中的非空断言会抛 `TypeError`

- **位置**：`packages/server/src/core/rooms.ts:438-448`、`507-510`
- **触发场景**：
  `turn()` 在第 438–439 行检查了 `alive(roomId, gen)` 与 `members.includes(botId)`，随后连续 `await` 了两次 I/O：
  - 第 440 行 `await this.host.setTurnMarker(...)`（远端 `hc` `file.write` RPC，耗时可观）；
  - 第 446 行 `await this.host.chats.setInflight(...)`（磁盘写入）。
  如果在这两次 `await` 期间，用户删除了该群（`DELETE /api/rooms/:id`）或删除了该 bot（`DELETE /api/bots/:id`）或移出了该成员：
  - 第 448 行直接调用 `this.prompt(roomId, cycle, botId, requests)`；
  - `prompt()` 第 509–510 行执行 `chats.roomMeta(roomId)!` 和 `this.host.bot(botId)!`，直接抛出 `TypeError: Cannot read properties of undefined`！
  - 如果是移出成员（没删群没删 bot），也会继续向已移出的成员发回合提示（违反 10.9「移除成员立即生效」）。
- **后果**：`runCycle` 异常中断（虽然顶层 `start()` 有 `.catch` 兜底不至于杀进程，但会留下错误日志、错误清理路径，或给已移出成员发提示）。
- **建议修法**：
  在 `setTurnMarker` 返回后、调用 `setInflight` 和 `prompt()` 之前再次校验：
  ```ts
  if (!this.alive(roomId, gen) || cycle.state !== 'running') return { result: null };
  if (!this.host.bot(botId) || !(this.host.chats.roomMeta(roomId)?.members ?? []).includes(botId)) return { result: null };
  ```

---

### 二、建议修（5 条）

#### S1（中｜状态不一致）：`POST /api/rooms/:id/discard-pending` 未拒绝正在进行中的讨论

- **位置**：`packages/server/src/core/crew.ts:394-403`
- **场景与后果**：如果多标签页或直接调 API 在群讨论进行中调用 `discardPending(id)`，第 399 行会直接调用 `markDispatched(id, last.seq)`，这不仅会清空当前讨论刚写下的 `inflight` 记录（破坏崩溃恢复），还会把 `superseding` 新进来的用户消息水位也一并推进，导致后续接替讨论 `pendingRequests` 为空直接静默消失。
- **建议修法**：`discardPending` 开头检查 `if (this.chats.get(id)?.kind === 'room' && (this.chats.get(id) as RoomChat).cycle) throw new CrewError('BOT_BUSY', '讨论进行中，请先停止讨论再跳过待处理消息');`。

---

#### S2（中｜去重与上限检查顺序错位）：`ingest()` 在 `(botId, botMsgId)` 去重前就检查 `cls.overCap`

- **位置**：`packages/server/src/core/crew.ts:1079-1097`
- **场景与后果**：bot 在单回合内发了第 6 条消息（达到 `TURN_HARD_CAP = 6`，`a.count` 变为 6），入库成功，但随后 `removeFiles` 因网络/RPC 抖动失败，第 6 条文件仍留在 `outbox/`。下次拉取重读第 6 条文件时，第 1079 行先算 `cls.overCap`（`count >= 6` 为真）而还没走第 1085 行的 `appendBot` 去重 → **已入库的第 6 条消息被误判为超上限，移入 `rejected/` 并向群里发了一条虚假的「这个回合发言太多」notice**。
- **建议修法**：先检查 `(id, botMsgId)` 是否已在 `p.chat` 中存在（或在 `ChatStore` 提供只读 `hasBotMsg(chatId, botId, botMsgId)`），已存在则直接走 `appendBot`（触发 `duplicate`/`conflict` 逻辑）而不算 `overCap`。

---

#### S3（中｜水位残留导致重复「继续讨论」）：`rooms.ts` `turn()` 在 `end === 'quiet'` 且 `count > 0`（已发言）时未推进 `dispatchedThroughSeq`

- **位置**：`packages/server/src/core/rooms.ts:462-483`、`334`
- **场景与后果**：若终端在某个回合实际上已经执行并调用 `crew say` 发了言，但因为 `hc` 事件丢了 `turn` 增量导致 60 秒后以 `end === 'quiet'` 结束：第 462 行因 `end !== 'quiet'` 跳过了 `markDispatched`，但第 469 行 `flushOutbox` 拉到了 `count > 0`，第 479 行判为 `result = 'spoke'`。讨论结束后第 334 行只清了 `inflight` 而未推进 `dispatchedThroughSeq`，界面仍显示 `pendingUserCount > 0` 与「继续讨论」（尽管 bot 已经回复完毕）。
- **建议修法**：在 `flushOutbox` 拿到 `count` 之后补一段：如果 `!ctx.dispatched && count > 0`，同样设 `ctx.dispatched = true` 并调用 `await this.host.chats.markDispatched(roomId, ctx.throughSeq)`。

---

#### S4（低｜安全卫生 / 提示词转义一致性）：`approvalNotePrompt()` 未对 `who(bot)` 做 `encLine` 编码

- **位置**：`packages/server/src/core/prompts.ts:125`（对照 `turnPrompt:98`）
- **说明**：`turnPrompt()` 严格遵守 10.8 规则，把 bot 的 `name`/`role`/`persona` 全部放进 `encLine(...)` 防止 `</crew-turn>` 闭合或换行注入；但 `approvalNotePrompt()` 第 125 行直接拼接了 `你是 ${who(bot)}。`，其中 `who(bot)` 包含未经转义的 `bot.name` 与 `bot.role`。虽然这两者来自用户配置（非 bot 不可信输入），为与全文件防御基线保持一致，建议同样做 `encLine` 或只放 JSON 字段。

---

#### S5（低｜杂项清理）：若干小瑕疵

1. **`controlApprovals` 集合只增不删**（`packages/server/src/core/crew.ts:133, 1188`）：已处理/过期/删 bot 后的 approvalId 永远留在 `Set` 里，建议在 `resolveApproval` 完成后及 `expireFor`/`dropBot` 时清理，避免长时间运行缓慢增长。
2. **`inflight` 在首个回合 `sendTurn` 明确 `failed` 时未即时清掉**（`packages/server/src/core/rooms.ts:446-452`）：如果第 1 个 bot `sendTurn` 返回 `failed`（确定没发出去），`inflight` 记录仍带着 `botId = bot1` 留在盘上，直到第 2 个 bot 覆盖或整次讨论结束；若 Server 恰好在这两步之间崩溃，重启 notice 会误报「这些消息可能已经发给了 bot1」。可在第 449 行 `if (sent.kind === 'failed')` 中清掉 `inflight`（仅当 `!ctx.dispatched`）。
3. **`~/.crew/turn` 目录权限与 `crew.sh` 时间戳边界**（`packages/server/src/core/crew.ts:604, 902`、`packages/cli/crew.sh:48, 117`）：`outbox` 目录显式做了 `chmod 700`，而 `hc file.write` 创建的 `~/.crew/turn` 目录沿用默认 umask（通常 0755），多用户宿主机上其他用户可读到当前回合标记（仅含 chat/cycle/turn id，风险较低，但在共享机上顺手 `chmod 700` 更严谨）；另外 `crew.sh:48` 用 `perl` `Time::HiRes::time` 做 `sprintf("%.3f")` 在小数点后 `.9996` 附近仍有进位成 `.000` 但秒未进位的经典浮点边界（`gettimeofday` 返回整数秒+微秒即可彻底消除）。
4. **超长待处理请求 notice 话术容易误导用户**（`packages/server/src/core/rooms.ts:242`）：文案写「请精简后重发，或点『不处理这些消息』」；因为超长时水位未推进，用户如果按前半句直接「精简后重发」，新消息只会**追加**在超长旧消息后面，总字数只会更长，必须先点「不处理这些消息」才能恢复（设计文档 10.8 原话如此，建议顺手改为「请先点『不处理这些消息』再精简重发」）。

---

### 三、核查通过的重点项（无问题）

- **`noteTo` 工作区改动**：`shared/models.ts`、`store/chats.ts:361,377`、`core/crew.ts:540`、`test/rooms.test.ts:673` 一致，群里审批附言落盘携带 `noteTo: a.botId`，刷新后前端可稳定展示「对 X 的审批说明」；单聊审批附言走 `resolvePlain` 不影响普通 DM 语义。
- **`FakeHerdr` 默认群回合改动**：`herdr/fake.ts:603-606` 只截取 `本次讨论要处理的用户消息` 段（截止于 `其他新消息` / `你之前忙时暂存的消息` / `\n---\n`），历史旧 `/need` 不再误触发。
- **提示词防注入（`prompts.ts`）**：`encLine` 将 `<` / `>` 转义为 `\u003c` / `\u003e`，单行 JSON 阻止换行伪造与标签闭合；`turnPrompt` 把 `roomInfo`、`profile`、受保护请求、历史、暂存全部走 `encLine`，且控制消息（审批附言、提问者不在群里的回答）已被 `isControlRequest` 排除出任何回合提示。
- **群消息权限与 `formerMembers` 重定向**：`outbox.ts` 严格校验 header / type / option 行数与换行，`chats.ts` 持久化 `formerMembers` 并随群归档保留，`crew.ts:1076-1102` 正确处理退群/删群转 DM 及非归属拒绝。
- **决策卡片两步持久化与崩溃补齐**：`chats.ts:206-214` 启动加载时自动用 `replyTo` 补齐缺失的 `need.answer`，`answerNeed` 在同一 `mutex` 下校验 `option`/`text`/`clientId` 幂等与冲突。

## 处理结果（Claude Code）

| 条目 | 结论 | 处理 |
| --- | --- | --- |
| B1 status 为 null 时 DM 不投 | 成立（真机上回合结束后 null 常见） | `canDeliver` 只拒绝 blocked；测试 + 真机冒烟加第二条 DM |
| B2 审批附言 | (2)(3) 成立；(1) 不成立：审批 pending 时终端是 blocked，DM 和群租约都不会准入，不存在并发发送 | 发送前基线跟上 `rt.turn`；明确失败只释放本次新建的占用 |
| B3 turnState 残留 | 成立 | 快照里 turn 变了或换终端时清掉 turnState；`markStopped` 清掉；60 秒兜底不再要求 turn 未变；测试 |
| B4 timeout 自动重发、误释放 | 成立（hc 的 send 没有 timeout 错误，超时只来自本地 RPC 超时，P1 就有） | timeout 按结果未知、不重发；只释放本次新建的占用；测试 |
| B5 adopt 顺序 | 成立 | 先进入 running 再 applyTerminal；建占用后立即 checkOcc |
| B6 机器断线 | 成立 | `checkOcc` 看机器 `online === false`（启动时未知不算）；机器状态变化时检查；断线时拉取失败不暂停讨论；测试 |
| B7 继续讨论丢失提问者优先 | 成立 | 算候选人时由回答消息的 `replyTo` 推出提问者；测试 |
| B8 写标记后未复核 | 成立 | 写标记后复核群、成员、bot |
| S1 讨论中 discard-pending | 成立 | 409 `BOT_BUSY`；测试 |
| S2 去重前判超上限 | 成立 | 已入库的消息不算超上限 |
| S3 安静结束但发了言 | 成立 | 发了言就推进水位；测试 |
| S4 附言提示里的 bot 名字 | 不改：name/role 是用户配置，不是 bot 输入，和 P1 的 DM 包装一致 |
| S5.1 controlApprovals 只增不删 | 成立 | 审批不再 pending 时删除 |
| S5.2 首个回合发送失败时 inflight | 不改：提示措辞是「可能已经发给了」，误报只多一句提醒 |
| S5.3 turn 目录权限、时间戳 | 不成立：`writeText` 以 umask 077 建目录；perl 用 `%09d` 截断纳秒，不四舍五入 |
| S5.4 超长提示话术 | 成立 | 改为「先点『不处理这些消息』，再精简后重发」 |

另外：清掉了上次提交里 rooms.test.ts 重复的 6 个用例（其中一份带调试输出）。

## Claude Code 评审前端

没有要改的。看过：数据合并沿用 P1 的 ver/rev 规则；决策卡片按钮只来自 `need.options`，重试复用 clientId；@ 高亮只按 Server 的 `mentions`，纯文本渲染；
群里普通用户消息不显示投递状态，附言失败不给「重试」（避免变成群讨论请求）；新加成员要求 `roomsEnabled`，后端只检查新加入的成员。
已知限制：成员条上的跳过/忙/失败提示随讨论结束（`cycle: null`）消失，不是规格写的 30 秒。
