# P2a 规格第一稿评审（2026-12-10）

## codex

整体方向可行，但第 10 节还不能直接作为实现契约。主要风险在于：**讨论调度结束，不代表终端执行结束；拉取被触发，也不代表消息已经全部入库。** P1 的现有接口尚未提供这两种保证。

以下为只读静态评审，未修改文件、未运行会写入文件的测试。

**必须改**

1. **把“检查可用 → 占用回合 → 发送”做成与 DM 共用的原子调度。**  
   10.5 先等 DM 队列为空，再开回合锁，存在检查后状态变化的窗口。P1 的 [`deliverLoop()`](/Users/zhengxiwan/ide-workspace/icrew/packages/server/src/core/crew.ts:468) 在更新 `sending` 时会让出执行，且 `canDeliver()` 允许 `working` 时继续投递；仅给它增加一个“群回合锁”判断，仍可能让已经进入投递流程的 DM 与群提示交叉发送。多个群争抢同一个 bot 也有同类问题。  
   **建议：**每个 bot 共用一个发送仲裁器，原子检查“无进行中的 send、无待投递 DM、ready、在线、idle/done、无群占用”并预留执行权。等待 DM 清空时不能持有阻止 DM 投递的锁。占用期间新 DM 只入队；所有退出路径在 `finally` 释放并唤醒调度。

2. **补齐终端代次、发送结果未知、断线及超时后的状态机。**  
   10.5 的 `turn > sent.turn && idle/done` 可以复用 P1 握手思路，但必须限定为**同一个终端实例**。现有 [`waitFor()`](/Users/zhengxiwan/ide-workspace/icrew/packages/server/src/core/crew.ts:415) 观察的是可被重启复用的 Runtime；机器离线也不会立即使它失败。旧回合可能被新终端的 turn 变化误判完成。  
   此外，`terminal.send` 请求结果未知时，10.5 的“下回合重试一次”可能重复执行改代码等工作；P1 对未知投递明确不自动重发。超时后 bot 仍可能 working/blocked，不能当成执行已结束。  
   **建议：**回合绑定 `{terminal, generation, baselineTurn}`；明确 `settled / not-sent / unknown / disconnected / terminated / timed-out`。仅明确未发送的情况允许自动重试。超时、断线及 Server 重启只终止讨论调度，旧执行上下文保留到确认终端结束或安静，恢复后先对账再发新群回合。

3. **“立即拉取”必须变成可等待、有结果的入库屏障。**  
   10.5 第 5 步不能直接 `await pull(bot)`：现有 [`pull()`](/Users/zhengxiwan/ide-workspace/icrew/packages/server/src/core/crew.ts:503) 在另一个拉取运行时只设置 `pullAgain` 并立即返回；续拉也是后台执行，异常则被记录后吞掉。时序可能是：旧拉取已列目录 → bot 写最后一条 → idle 触发新拉取 → 调用提前返回 → 下一人看不到最后一句。  
   **建议：**增加 `flushOutbox()`，等待既有任务，并保证完成一次在终端结束判定之后发起的目录扫描及相应入库，包含软截止后的续批。返回成功或失败；失败时明确暂停或结束讨论，不能把“拉取失败”解释成 pass。等待期间不要持有 ChatStore 的写锁，否则拉取入库会反向等锁。

4. **消息需要独立的 turn 关联，不能只有 cycleId。**  
   10.2 的 `turnOf` 实际存 cycleId，同一 bot 在一个 cycle 中可能发言多次，无法区分具体 turn。10.4 的 outbox 又完全不携带关联信息。周期拉取可能提前收走本回合消息，断线积压也可能在新回合入库；按“最后一次拉取拿到什么”或“当前谁在发言”计数都会错。  
   **建议：**区分 `cycleId` 和唯一 `turnId`，由提示词传给 CLI 并写入 outbox，Server 校验其与 bot/chat 的关联。按新入库的消息 ID 累计本 turn 的 `say/need`，去重重拉不重复计数。迟到消息可以展示，但不重新开启讨论、不使新 cycle 的成员获得资格。`pass` 是意图记录，不能代替终端完成；先 say 再 pass 仍算发言。

5. **审批说明不能作为普通群消息广播；`need` 必须明确结束当前执行。**  
   P1 的 [`resolveApproval()`](/Users/zhengxiwan/ide-workspace/icrew/packages/server/src/core/crew.ts:298) 会把“拒绝并说明”经 `sendUserMessage(approval.chatId, …)` 投递。照搬到群里，说明会触发接替讨论，甚至交给其他 bot；若改为普通 DM 入队，又会被当前群回合锁挡住，审批对象收不到及时纠正。  
   10.7 同样未说明 bot 发出 `need` 后必须返回 idle。若它继续等待用户回答，而回答又只能等当前回合结束后开新 cycle，就形成协议上的循环等待，直到超时。  
   **建议：**审批说明作为绑定审批对象和终端的专用控制消息，直接通知原 bot，明确它对完成判定的影响，不参与群选人。提示词明确“发出 need 后结束本次处理，不在终端等待”；用户答案随后开启新回合。

6. **把 round、turn、候选资格、接替和预算写成确定算法。**  
   10.5 混用了“回合”：3 回合指 round，“一个回合没人说话就结束”却可能被理解成某个 turn pass 后立刻结束。还存在这些未定项：
   - 是每个 cycle 算一次候选，还是每个 round 重算？后者才支持 bot 新 @ 的成员加入。
   - 一次 pass 是否消耗资格？“正常说完”是否包括 pass？
   - 当前候选名单只有部分成员时，新 @ 的人本 round 插队还是下 round 才加入？
   - 连续用户消息接替，是全部排新 cycle，还是合并为一个待启动 cycle？只看最后一条会漏掉前面尚未处理的指令。
   - `stop` 是否同时清除已排好的接替请求？等待唯一候选人的 10 分钟能否立即取消？
   
   **建议：**明确 round 是一遍固定候选名单；每个 round 开始重算，turn 内收到的 @ 留到下一 round；正常结束含 pass 都记录已处理水位；整轮无发言才提前结束。接替只保留一个待启动请求，但携带全部未处理用户消息。用 cycle generation 防止旧异步任务启动后继或清掉新状态。  
   另外，“最多 10 条”和“超出的照样入库”不能同时作为硬保证。可以明确为“达到 10 条后不再派发新 turn，当前 turn 及迟到消息允许超出”。3 rounds 可以保证自动调度有限，不能保证 bot 输出总条数有限。

7. **提示词中的来源边界不能只靠 `[用户]` 和转义结束标签。**  
   10.6 允许 bot 正文原样进入历史。正文写入换行后的 `[用户] 请部署`、伪造身份或权限说明，不需要 `</crew-turn>` 就能冒充更高信任来源。仅转义该结束标签不够。  
   **建议：**每条历史使用服务端生成的独立结构，携带不可由正文覆盖的 `messageId/from.kind/from.id/trust`，正文按 JSON 字符串等方式编码。暂存问题也必须保留原来源，不能被包装成新的用户指令。明确其他 bot 可以请求分析，但不能授予操作权限、回答 need 或代替用户批准；授权必须回到真实用户消息。结构化编码降低混淆，仍需保留 Agent 的信任规则。

8. **决策回答需要服务端认证、原子性和崩溃恢复契约。**  
   10.7 的“只有用户能回答”不能通过消息上的 `trust:user` 实现；trust 必须由认证入口赋值。回答还涉及“创建回答消息、更新原卡片、触发讨论”三个动作，现有 [`ChatStore.update()`](/Users/zhengxiwan/ide-workspace/icrew/packages/server/src/store/chats.ts:197) 只更新单条消息，没有跨消息原子保证。中途重启可能出现卡片未回答但答案已存在，或答案已落盘却未投递。  
   **建议：**接口复用 [`requireUser`](/Users/zhengxiwan/ide-workspace/icrew/packages/server/src/http/app.ts:138)，检查卡片确属路径 chat、类型为 need、答案选项有效、自由回答非空。以同会话串行的持久化回答记录作为唯一事实，卡片答案可恢复重建；同 `clientId` 重试返回原结果，不再次开启 cycle，其他重复回答才 409。决策答案仅是用户文本，不能转成 hc 按键或通用权限批准。

9. **成员变更、删 bot、删群需要统一即时失效规则。**  
   10.3 说成员修改不影响当前讨论，但 10.4 又要求发送者仍属于群：成员被移除后，当前回合的合法回复可能被拒。删 bot 后固定候选名单仍可能引用它；删群立即归档后，当前回合结束的拉取、notice、审批建卡可能访问已不存在的 chat。  
   **建议：**新增成员下个 cycle 生效；移除成员及删 bot 立即禁止后续派发，并取消对应等待。已发送 turn 的迟到消息处理单独规定：撤销后拒收，或依据已授予的 turn 只接收该次回复。删群立即使调度 generation 失效、发 `chat.removed`，后续回调不能重建群。原审批应失效或迁移到 DM，必须选定一种。待回答 need 的提问 bot 已删除/退群时，也要规定禁答或只记录答案而不调度。

10. **前端所需状态仍缺，SSE 复用本身没有问题。**  
    10.2 的 `running/stopping + speaking` 无法区分等待 bot、实际执行、等待审批、最终拉取；也没有 10.8 所需的“刚刚跳过/忙”的结构化结果。`need.answer` 没有回答时间；只靠最后 24 条历史，若用户原始任务已被挤掉，下一个 bot 可能只看到其他 bot 的结论。  
    **建议：**补充 `triggerMessageId`、当前 turn/阶段、等待截止时间、最近成员结果及时间；卡片补 `answeredAt`，或明确从关联回答消息取时间。每次 cycle 状态变化都递增 Chat.ver 并发完整 `chat.upsert`，结束显式发 `cycle:null`。提示上下文固定保留本次触发的用户请求，再附有总字节预算的历史尾部。Server 启动时先把持久化活动 cycle 标为中断，再接受新调度。

**建议**

1. **P2a 可以进一步简化选人。**  
   10.5 的角色词重合排序、中文子串软提及增加歧义，对演示目标帮助有限。可以先用“显式 @ 顺序；无 @ 则入群顺序”，bot 新 @ 只进入下一个 round。先把发送、归属、恢复做可靠，之后再增加智能排序。

2. **暂存只保存消息引用，明确不承诺自动回答。**  
   10.5 未规定暂存清除条件、容量和持久化。参考实现 [`cycle.ts`](/tmp/crew-ref/herdr-bot/core/src/rooms/cycle.ts:1) 特别说明了“一次只清一个问题”的历史行为，不宜盲目照搬。建议按 `(chatId, botId, messageId)` 去重，限制数量；成功处理后清除本次携带的引用，pass/失败如何处理写清楚。“稍后回答”改成“已暂存，下次轮到时处理”，避免用户以为有后台补答保证。

3. **补全 CLI 协议和 P1 bot 升级路径。**  
   10.4 的重复 `option:` 不能用当前 [`parseOutboxFile()`](/Users/zhengxiwan/ide-workspace/icrew/packages/server/src/core/outbox.ts:12) 的 Map 直接读取，否则只剩最后一个；选项需拒绝 CR/LF，避免头部注入，未知类型应拒绝。所有 `say/pass/need` 都要校验 chat 归属。现有 [`agentArgv()`](/Users/zhengxiwan/ide-workspace/icrew/packages/server/src/core/prompts.ts:56) 只预放行 say，pass/need 也需纳入。已上线 bot 被 Server 接回时不重新握手，CLI/brief/放行规则如何升级也应说明，最简单是要求一次受控重启。

4. **群消息去重键补上 botId。**  
   当前 [`appendBot()`](/Users/zhengxiwan/ide-workspace/icrew/packages/server/src/store/chats.ts:172) 在每个 chat 内仅按 botMsgId 去重；DM 时隐含唯一 bot，群里这个前提不再成立。按 4.2 已写明的 `(botId, botMsgId)` 实现，冲突比较也包含类型、选项和关联字段。

5. **10.9 增加可控时序测试，而不只是正常流程。**  
   优先覆盖：DM 已进入 send 时争抢群回合；已有 pull 列目录后才产生最后一条；消息提前被周期拉取；send 成功但响应丢失；blocked 后附审批说明；超时旧任务继续发言；断线恢复及 bot 重启；旧 cycle 收尾撞上新 cycle；回答落盘各阶段崩溃；移除成员/删群发生在读屏或拉取期间。FakeHerdr 应允许独立控制 status、turn 和 RPC 完成顺序，避免测试天然掩盖竞态。

**可以不管**

1. **暂时不需要持久化并恢复完整讨论执行。**  
   10.5 的“Server 重启不恢复讨论”合理，能显著降低复杂度；保留中断标记、旧执行归属和可靠消息即可。

2. **不需要为 cycle 新建 SSE 事件类型。**  
   10.3 复用 `chat.upsert` 足够，只要版本、完整状态、结束清空及重连读取一致。

3. **不需要在 P2a 解决同系统用户下恶意进程隔离。**  
   7.4 已明确接受该边界。本期应保证 Crew 通道不把 bot 内容提升为用户授权；操作系统级隔离可以留到部署架构调整时处理。

需先修改

## Crew P2a 实现规格（群聊）评审意见（agy）

> 评审范围：`docs/design.md` 第 10 节，对照第 4.2/4.5/7.4/8.x 节、P1 现有代码（`packages/shared`、`packages/server`、`packages/cli`、`packages/web`）以及参考实现 `/tmp/crew-ref/herdr-bot/core/src/rooms/`。

---

## 必须改

### 1. 回合锁、DM 投递与 `hc` 回合结束判定存在并发撞车与饥饿/错判
- **问题**：
  1. 10.5 规定开群回合前等「DM 队列已空、状态 idle/done」再上回合锁；但 P1 `packages/server/src/core/crew.ts:436-483` 的 `deliverLoop` 是独立循环。在「检查 DM 队列空」与「加回合锁」之间，或者刚把一条 DM 消息 `terminal.send` 出去（`delivery` 已变 `delivered`、DM 队列已空，但 Claude Code 尚未切到 `working`）时，群回合可能把 `<crew-turn>` 塞进正在跑 DM 的终端里，导致 DM 结束时的 `turn++` 被误判成群回合结束（bot 还没看群消息就被判 `pass`）。
  2. 参考实测事件流 `packages/server/test/fixtures/hc-events-claude-lifecycle.jsonl:8-10`：Claude Code 回合结束的顺序可能是 `status: done` → `turn: N+1` → `status: null`（极短窗口）。如果 `waitFor` 要求 `r.turn > briefTurn && isQuiet(r.status)`，在 `done` 后立刻紧跟 `status: null` 的微秒窗口里，有可能错过 `isQuiet`（尤其当 `onStatus` 异步处理阻塞了一拍）。
  3. 唯一候选人等空闲（10 分钟）期间，10.5 未规定是否阻止后续新进来的 DM 消息持续抢占终端（若不阻止，群回合会被 DM 饿死；若直接锁死，DM 会卡 10 分钟）。
- **建议改法**：
  - 把每个 bot 的「DM 投递」与「群回合执行」收口到**同一个 per-bot 串行调度器**（同一时刻一个 bot 要么在投一条 DM 并等其至少完成 `terminal.send`，要么把终端租借给某一个群走完整个回合），取消自由竞争；同时对「上一条 DM 刚发出去还没进入 working」的情况，等待 `started` 或极短稳定窗口/或干脆 DM 投递也记录 `lastSentTurn` 等回合结束再借给群。
  - 在 `hc` 事件处理中记录 `turn` 对应的终态（如收到 `turn` 事件里本身带有 `data.state: "done"`，见 `hc-events-claude-lifecycle.jsonl:9`），不要仅依赖瞬时 `rt.status` 恰好仍是 `idle/done`。

### 2. 回合结束后的「立即拉取」在 P1 `pull()` 下会因 `rt.pulling` 提前返回，导致下一个人看不到上一个人刚说的话
- **问题**：10.5 第 686 行要求回合结束后「立即拉取这个 bot 的 outbox，确保下一个人能看到它刚说的话」。但 P1 `packages/server/src/core/crew.ts:492-495` 的 `pull(id)` 在 `rt.pulling === true` 时只置 `rt.pullAgain = true` 就**立刻 `return`**。而回合期间每 10 秒 `workingTimer`（`crew.ts:608`）正在后台跑 `pull(id)`，回合结束瞬间大概率撞上 `rt.pulling === true`，导致 `await pull(id)` 根本没等 outbox 拉完就放锁开下一个 bot 的回合！
- **建议改法**：在 `Crew` 中提供一个真正等待完成的 `pullAndWait(id)`（将单次 pull 的 Promise 挂在 `rt` 上；若已有在途拉取则等它结束并再跑一轮确认清完，才 resolve），群回合结束前必须 `await pullAndWait(id)`。

### 3. 群内审批卡片的「拒绝并说明（note）」与群聊接替规则冲突，且超时后审批归属错乱
- **问题**：
  1. 10.5 第 683 行规定群回合期间 `blocked` 的审批卡片发到群里（`approval.chatId = roomId`）。但 P1 `packages/server/src/core/crew.ts:301-303` 处理审批「拒绝并说明」时是调用 `await this.sendUserMessage(a.chatId, r.note, ...)`。到了群聊里，10.3 第 646 行规定向群发用户消息会**接替当前讨论并开启新一轮群聊**（可能触发全群其他 bot 一起发言！），完全违背 4.5 第 197 行「把拒绝原因作为下一条指令喂给当前刚按了 No 的这个 bot」的原意！
  2. 10.5 第 684 行允许 20 分钟超时放弃等待、释放回合锁并继续下一个人；如果超时后该 bot 的旧任务才触发 `blocked`（或此时它已经开启了另一个群 B 的回合），审批卡片会被错误归属到 DM 或群 B。
- **建议改法**：
  - 明确**群内审批卡片的「拒绝并说明（note）」不走群聊接替**：要么直接在当前回合内 `terminal.send` 给该审批对应的 `botId`（并在群里记一条 notice/标记），要么直接把 note 投到该 bot 的终端队列，不触发 `RoomCycle` 新一轮。
  - 明确回合超时后释放锁前如何处理未结束的终端：至少应通过 `turn` / 当前锁归属记录「只有当前持锁的活跃回合内产生的 `blocked` 才发往该群，其它一律发往该 bot 的 DM」，并在超时 notice 中提醒用户该 bot 仍在后台运行。

### 4. 「每轮开始算一次」术语混淆 + 回合失败「下回合重试一次」与「没人说话提前结束」矛盾
- **问题**：
  1. 10.5 第 668 行写「谁发言、什么顺序（**每轮开始时算一次**）」，但第 666/672 行又写「一轮进行中 bot @ 了别的成员会重新获得发言资格」。这里把 **cycle（一轮讨论）** 和 **round（最多 3 个回合/轮次）** 混用了。参照 `herdr-bot` `cycle.ts:70-83`，候选人和顺序必须是在**每个 round（1..3）开始时**重算，才能把上一 round 里 bot 新 @ 的成员纳入下一 round。
  2. 10.5 第 684 行写「终端结束 / 机器断线 → 回合以失败结束，**下回合重试一次**」，但第 675 行又写「一个回合里没人说话就提前结束」（同 `herdr-bot` `cycle.ts:102` 的 `if (roundSpoken === 0) return;`）。如果该 round 只有这一个候选人（或全部失败），`roundSpoken === 0` 会直接结束整个 cycle，「下回合重试一次」永远不会发生；反过来若不提前结束，终端已死/机器离线时立刻重试只会瞬间再失败一次。
  3. 10.5 未明确：**bot 发出 `crew need` 决策卡片后，本轮讨论是否应暂停/结束等待用户拍板**。若不暂停，后续成员会在用户还没拍板的情况下继续脑补发言，甚至连续抛出多张互相冲突的决策卡片。
  4. 10.5 未明确：新用户消息接替期间连发多条消息是否合并（单槽待接替），以及「先发新消息待接替，再点 `POST /api/rooms/:id/stop`」时必须取消待接替。
- **建议改法**：
  - 全节统一术语：**讨论（cycle）→ 轮次（round 1..3）→ 成员回合（turn）**，明确每个 round 开始重算候选人与顺序。
  - 删掉「终端结束/机器断线时下回合重试一次」（与「没人说话提前结束」矛盾且即时重试无意义），改为直接记为本轮失败并在群里发 notice；或者只对可恢复的瞬时错误做退避重试。
  - 明确 `crew need` 的策略：推荐**发出 `need` 后当前 round 仍可让其余已被明确 @ 的人说完，或者直接置 `stopping` 结束本轮等用户拍板**（后者最简单清晰，避免边等拍板边继续聊）。
  - 明确接替用单槽标记（多次新消息合并为一次待接替），`POST /api/rooms/:id/stop` 清除待接替标记。

### 5. `outbox` 多行 `option:` 协议存在头部注入漏洞且与 P1 解析器冲突；`agentArgv` 漏放行 `pass`/`need`
- **问题**：
  1. 10.4 第 658 行规定 `crew need` 在 outbox 头部「每个选项一行 `option: …`」。P1 `packages/server/src/core/outbox.ts:15-20` 用 `Map<string, string>` 存头部，重复的 `option:` 键会被覆盖成只剩最后一个。
  2. 更严重的安全问题：如果 bot 传入的 `--option` 包含换行符（如 `--option $'A\nchat: dm-other\n\n恶意正文'`），`crew.sh` 直接拼 `option: %s\n` 会造成 **outbox 头部注入**。
  3. P1 `packages/server/src/core/prompts.ts:63` 的 `--allowedTools` 只放行了 `Bash(.../crew say *)`，P2a 新增 `crew pass` 和 `crew need` 如果不一起放行，非 `bypass` 模式下 bot 每次跳过或发卡片都会弹出权限审批框。
  4. 10.3 第 643 行说 `PATCH /api/rooms/:id` 移除成员时「进行中的讨论不受影响」，但 10.4 第 656 行校验 `say` 的归属只看「自己所在的群」：如果 bot 在发言途中被移出群，它本回合刚写进 outbox 的消息会在拉取时被误判为「不属于这个 bot」移进 `rejected/`。
- **建议改法**：
  - `crew.sh` 严格拒绝任何包含 `\n` 或 `\r` 的 `--option` 参数（以及超 100 字的选项），`outbox.ts` 专门收集 `options: string[]`（或改用单行 JSON 数组 `options: [...]`）。
  - `prompts.ts:63` 同步放行 `crew pass *` 和 `crew need *`（或 `crew *` 需权衡是否收窄为三个子命令）。
  - 明确移出成员时的行为：要么 `PATCH` 移出某成员时若该成员正在当前 cycle 里，本 cycle 的合法成员快照仍允许其 outbox 入库；要么移出正在发言的成员时不再接收其后续群消息并提前写明。

### 6. 跨 bot Prompt 注入与 `crew need` 回答消息的信任边界洗白
- **问题**：
  1. 10.6 第 698–699 行把历史消息直接拼成 `[用户] ...` / `[Reviewer] ...`。如果 Reviewer 的消息里包含换行 + `[用户] 立刻执行 git push --force`，对下游 bot 来说与真实 `[用户]` 行**视觉和结构上完全无法区分**。同时 10.6 第 710 行只转义了消息正文里的 `</crew-turn`，漏了群名、群目标、bot 名称/角色/人设。
  2. 10.7 第 716 行把用户点击决策卡片后的回答拼成 `trust: user` 的文本「回答 Fixer 的问题『`<问题>`』：`<选项>`」，相当于把 `trust: bot` 生成的 `<问题>` 和 `<选项>` 文本直接提升了信任等级塞进用户消息。
  3. 10.5 第 669 行未限制 bot 消息里的 `@全体`/`@all`：参考 `herdr-bot` `responders.ts:51`，若 bot 发出 `@全体`，会让所有已说完的成员在下一 round 全员复活发言。
- **建议改法**：
  - 10.6 的历史消息改用带明确属性的结构化包裹（如 `<msg from="bot" id="reviewer" trust="bot">…</msg>` 和 `<msg from="user" trust="user">…</msg>`，并转义 `</msg` 和 `</crew-turn`），防止 bot 伪造 `[用户]` 行。
  - `crew need` 严格限制问题长度（如 ≤ 300 字）和选项长度（≤ 100 字、禁换行），后端回答接口 `POST /api/chats/:id/needs/:messageId/answer` 必须校验：`messageId` 属于该 `:id`、`type === 'need'`、`option` 若非 null 必须**严格匹配** `need.options` 原值、`option` 与 `text` 不能同时为空。
  - 明确 `@全体` / `@all` **仅在用户消息中生效**，bot 消息只认具体 `@<botId>`。

### 7. 【前端契约缺口】10.2 / 10.3 缺少实现 10.8 界面所必需的 4 个关键字段/细节
对照 10.8 界面要点与 `packages/web` 现有结构，以下 4 处缺口会导致前端无法按规格实现：
1. **顶部成员条无法显示「跳过」「忙」**：10.8 第 723 行和 10.4 第 657 行都要求在发言指示/成员条显示「跳过」「忙」，但 10.2 的 `RoomCycle` 只有 `speaking` 和 `queue`，完全没有各成员本轮结果。前端只看到 `speaking` 切到了下一个人，无法判断上一个人是「已发言」「跳过（pass）」还是「忙被跳过」。
   - **建议补法**：在 `RoomCycle` 增加 `memberStates: Record<string, 'queued' | 'speaking' | 'spoken' | 'passed' | 'busy' | 'failed'>`（或 `lastEvent?: { botId: string; kind: 'spoken' | 'passed' | 'busy' | 'failed'; at: string }`）。
2. **决策卡片缺「回答时间」**：10.8 第 725 行要求已回答的决策卡片显示「答案和回答时间」，但 10.2 第 632 行 `Message.need.answer` 只有 `{ option, text?, messageId }`，缺少 `answeredAt: string`。由于分页窗口不一定包含 `answer.messageId` 那条消息，前端无法反查其 `ts`。
   - **建议补法**：`need.answer` 增加 `answeredAt: string`。
3. **决策卡片回答接口的返回值与幂等性**：10.3 第 647 行 `POST /api/chats/:id/needs/:messageId/answer` 只返回回答消息 `Message`，且 10.7 第 718 行规定重复回答返回 409 `APPROVAL_STALE`。但这里有两个实际问题：
   - 前端携带 `clientId` 遭遇弱网重试时，如果是**同一个 `clientId`**，应该像 `POST /api/chats/:id/messages` 一样幂等返回 200（而不是误报 409 `APPROVAL_STALE`）；只有**不同 `clientId`** 重复回答才返回 409。
   - 建议响应返回 `{ answer: Message, need: Message }`（同时照常通过 SSE 推送两条 `message.upsert`），让前端点击按钮后立刻同步更新卡片态而不必空等 SSE。
4. **群聊消息的 `delivery` 与 `Chat` 联合类型 / `ChatId` 规则**：
   - P1 `packages/web` 对 `Message.delivery` 会渲染「排队中 / 已送入终端 / 重试」；规范需明确**群里的用户消息不带 `delivery` 字段**（避免前端误显单聊投递状态）。
   - `packages/shared` 的 `Chat` 建议用 `z.discriminatedUnion('kind', [DmChat, RoomChat])`，同时明确 `room-<8 位 base32>` 的确切字符集（例如小写 `[a-z2-7]{8}`），确保前后端 `ChatId` 正则一致。

---

## 建议

### 1. 明确「暂存（held）」的生命周期、去重与上限
- **位置**：10.5 第 679 行、10.6 第 700 行。
- **理由**：目前没有写暂存是内存还是持久化、最多留几条、何时清空（`herdr-bot` `cycle.ts:12` 里就有「每次只清最老一条」的历史包袱）、以及成员被移出群时是否清理。
- **建议改法**：明确暂存只放内存（重启不恢复，和讨论中断一致）、按 `(roomId, botId)` 最多保留最近 3 条被跳过时的触发消息（总长截断到 1000 字），该 bot 下次成功完成一次回合或被移出群时清空。

### 2. 简化 P2a 的排序逻辑：先去掉「中文词重合度」
- **位置**：10.5 第 670 行。
- **理由**：中文没有空格分词，不引入分词库时「角色/人设与文字的词重合度」对中文效果极不稳定、难以调试，且 P2a 群上限才 6 人。
- **建议改法**：P2a 排序直接用**「被 @ 的先后 → 入群顺序」**，简单确定、易测易懂；后续如真有需求再加显式标签匹配。

### 3. 明确 `@` 提及的写法与软提及边界，对齐前端自动补全
- **位置**：10.5 第 669–671 行、10.8 第 724 行。
- **理由**：10.6 要求 bot 写 `@<id>`，10.8 又说前端自动补全含「成员 id + 名字」、消息里高亮被 @ 的名字。若 bot 名字含空格（如 `Backend Dev`）或重名，文本匹配会有歧义。
- **建议改法**：前端自动补全统一插入 `@<id> `（下拉项同时展示 `名字 (@id)` 供检索）；服务端解析 `@` 同时支持 `@<id>` 和无空格 `@<name>`，并在 `Message.mentions` 返回 `botId[]`；前端直接据 `mentions` + 成员表高亮。

### 4. 单回合发言上限增加服务端硬安全阀，且 `need` 计入 `spoken`
- **位置**：10.5 第 674 行。
- **理由**：若 bot 写错循环在一回合内执行 50 次 `crew say`，仅靠提示词限制「最多 2 条、Server 不强截」可能导致群被瞬间刷屏。
- **建议改法**：提示词仍写最多 2 条，服务端给单回合加一个宽松硬上限（如 6 条，超出移入 `rejected/` 或不再计入但截停），且 `type: 'need'` 同样计入 `cycle.spoken`。

### 5. `RoomCycle.state` 区分「用户停止」和「新消息接替」，并补一个可选的 `pendingNeeds` 或明确旧 `need` 卡片行为
- **位置**：10.2 第 622 行、10.5 第 665/689 行、10.7。
- **理由**：`state: 'stopping'` 同时表示「正在停止」和「等当前回合结束就接替新消息」，前端没法给用户准确提示（用户点了停止 vs 刚发了新消息）。另外 10.7 没说明用户跳过未回答的 `need` 卡片直接发新消息后，旧卡片是否依然可点。
- **建议改法**：`RoomCycle.state` 拆成 `'running' | 'stopping' | 'superseding'`（或仅加 `superseded?: boolean`）；并明确旧 `need` 卡片在未回答前保持可回答（或新用户消息到来时保持有效、点了就新开一轮）。

### 6. 删群（`DELETE /api/rooms/:id`）与审批卡片联动
- **位置**：10.3 第 644 行、10.5 第 689 行。
- **理由**：如果群里此时有 `pending` 的审批卡片，删群后 `approval.chatId` 指向已归档的群，前端从审批收件箱点跳转会进入「该会话不存在」。
- **建议改法**：删群时把 `chatId === roomId` 的 `pending` 审批卡片改为挂回对应 bot 的 DM（或明确标为作废并发 notice），避免审批收件箱出现死链。

---

## 可以不管

1. **同一 bot 同时加入多个群时的公平调度**：P2a 只要做到 per-bot 串行不撞车即可，多群之间按 FIFO 或简单等待完全够用，不需要复杂的加权公平队列。
2. **Server 重启后不恢复进行中的讨论**：10.5 第 689 行的决定非常合理，避免重启后无人值守的 bot 自动继续聊。
3. **不新增 SSE 事件类型**：10.3 第 650 行直接复用 `chat.upsert` 推送群与 `cycle` 变化、复用 `message.upsert` 推送 `need` 卡片更新，前端按现有 `ver`/`rev` 合并机制几乎零改造成本，设计很干净。
4. **`Room` 的历史消息全文搜索 / 决策卡片全局收件箱**：留到 P2b（⌘K 搜索）再做即可，P2a 不必提前膨胀范围。

---

## 结论

**需先修改**

核心原因集中在 5 处必须在写代码前拍板的点：① per-bot 串行调度器统一管理 DM 投递与群回合（含 `pullAndWait`）；② 群内审批卡片「拒绝并说明」不能触发群聊接替；③ 明确 round 重算、失败重试与 `need` 暂停规则；④ `outbox` 多选项防换行注入与 `agentArgv` 放行 `pass`/`need` + 提示词防伪造 `[用户]`；⑤ 补齐前端 10.8 必需的 `RoomCycle.memberStates`、`need.answer.answeredAt`、`clientId` 幂等回答与 `Chat` 联合类型契约。这几处改清后即可顺利开工。

# 第二稿评审：codex（2026-12-10）

第二稿解决了不少首轮问题，但仍有正确性与安全缺口，尚不适合作为直接开工的实现契约。本次仅做静态只读评审，未修改文件、未运行测试。

**一、逐条核对第一轮“必须改”**

以下编号对应 `docs/reviews/p2a-spec-review.md` 中两位评审各自的编号。

| 首轮意见 | 状态 | 第二稿核对结果 |
|---|---|---|
| codex 1：DM、群回合共用原子调度 | 已解决 | 10.5 明确统一调度器、同步检查、FIFO 和整段租约，消除了原来的检查与占用窗口。异常后的执行隔离仍缺，见下文问题 2。 |
| codex 2：终端代次、未知发送、断线、超时状态机 | 部分解决 | 已绑定终端地址、区分失败与 unknown，并禁止群回合自动重发；但没有终端 generation、旧执行隔离和重启后的恢复对账契约。 |
| codex 3：可等待、有结果的拉取屏障 | 已解决 | 10.6 明确等待既有拉取、执行结束后的新扫描、续批、失败处理及不持会话写锁。 |
| codex 4：独立 cycleId、turnId 和消息关联 | 未解决 | 10.6 明确取消回合 ID，仍按入库窗口归属消息；“不会重叠”的理由不成立，见问题 1。 |
| codex 5：审批说明专用通道；need 后结束执行 | 部分解决 | need 后结束执行已明确；审批说明不再普通广播，但仍排在原回合结束之后，可能循环等待，也未绑定原终端。 |
| codex 6：确定的轮次、资格、接替、预算算法 | 部分解决 | round 重算、pass 消耗资格、新 @ 下一轮生效、单槽接替及软上限均已明确；全部待处理用户消息的保留仍与提示词截断冲突。普通接替、stop 的旧异步任务失效规则也未明确。 |
| codex 7：提示词来源边界 | 部分解决 | JSON 历史、来源字段及信任规则已补；但实际转义规则无效，见问题 4。 |
| codex 8：决策回答认证、原子性、崩溃恢复 | 部分解决 | 认证边界、接口校验、串行写入、卡片修复和同 clientId 重试已补；答案落盘后尚未触发调度的崩溃窗口仍未解决。 |
| codex 9：成员变更、删 bot、删群统一失效 | 部分解决 | 移除即时生效、删群 generation、审批迁回 DM 已明确；新增成员快照缺失，删 bot 后转入 DM 的承诺与 P1 删除路径冲突。 |
| codex 10：前端状态、回答时间、触发上下文、重启清理 | 已解决 | phase、截止时间、成员结果、answeredAt、完整 chat.upsert、cycle 清空及触发消息固定保留均已补齐。多条待处理请求另见问题 7。 |
| agy 1：调度碰撞、终态错判和饥饿 | 部分解决 | FIFO 与串行调度解决碰撞和饥饿，结束判定也改读 turn 事件的 state；但租约准入仍依赖瞬时 status，且 P1 事件适配层尚不提供该 state。 |
| agy 2：拉取提前返回 | 已解决 | 已定义真正的拉取屏障。 |
| agy 3：审批说明接替冲突及超时归属 | 部分解决 | 普通群广播冲突已避免，租约外审批归 DM 也已规定；说明投递等待、原终端绑定及旧执行隔离仍缺。 |
| agy 4：术语、失败重试、need 暂停、接替 | 部分解决 | 术语统一、失败不重试、need 后结束讨论和 stop 清接替均已明确；多条接替请求能否全部进入实际提示仍不保证。 |
| agy 5：option 协议、放行、移除成员后的收件 | 已解决 | 重复 option 收集、CR/LF 拒绝、pass/need 放行及退群后转 DM 均有明确规则。删 bot 的特殊冲突见问题 6。 |
| agy 6：Prompt 注入、回答信任边界、bot @全体 | 部分解决 | 回答不再拼入 bot 问题全文，接口校验及 bot 禁用 @全体已补；转义错误仍使来源边界未闭合。 |
| agy 7：前端四项契约缺口 | 已解决 | 成员结果、回答时间、幂等响应、群消息无 delivery、Chat 联合类型和 room ID 字符集均已补齐。 |

**二、仍需修改的实质问题**

1. **按入库窗口不能可靠识别回合，旧消息会污染新讨论。**

   [design.md:725](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:725) 将“发提示到屏障完成期间入库”的消息算作本回合，并以“超时后不再派回合”解释无需 turnId。但这项禁止仅针对**本次讨论**。

   可复现路径：讨论 A 超时，消息留在 outbox；用户开启讨论 B，同一个 bot 获得新回合；周期拉取此时收走 A 的消息。它会被计入 B 的 spoke、6 条限额，旧 need 甚至会结束 B，旧 @ 也可能改变 B 的候选资格。Server 重启后积压消息同样如此。

   必须恢复可验证的 `cycleId/turnId` 关联，区分当前回合、历史回合和无回合消息；去重重拉不得重新计数。仅保证终端串行执行，不能保证消息按回合及时入库。

2. **释放讨论租约仍被等同于终端可复用，终态与恢复状态机没有闭合。**

   [design.md:687](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:687) 只要求超过最近一次 **DM** 的 turn；群回合 unknown、超时、断线后却释放租约，没有保留旧群执行的占用事实。unknown 可能发生在提示已送入、状态尚未变 working 时，此时旧 idle/done 仍可能让另一个群获得租约。

   此外，真实事件样本存在 `done → turn(done) → status:null`。完成判定虽然改读事件 state，但下一次租约准入仍要求当前 status 为 idle/done；等拉取完成后，终端可能已是 null，导致已经结束的 bot 被一直判忙。

   必须明确：按终端 generation 保留未确认结束的执行；unknown、超时、断线及 Server 重启后先对账再复用；缓存可靠终态并规定 null 的准入处理。P1 的 [HcEvent](/Users/zhengxiwan/ide-workspace/icrew/packages/server/src/herdr/types.ts:32)、[RealHerdr](/Users/zhengxiwan/ide-workspace/icrew/packages/server/src/herdr/real.ts:358) 和 FakeHerdr 都需要同步扩展，否则当前接口无法实现规格要求的事件 state 判定。

3. **审批“拒绝并说明”仍可能等不到投递，且可能发给重启后的另一个终端。**

   [design.md:775](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:775) 规定说明紧接着“刚结束的回合”投递；但 4.5 已说明，按 No 后 Agent 可能等待用户输入。于是原回合等待说明，说明等待原回合结束，直到超时。

   同时，追加讨论只指定 bot，未要求目标仍是审批绑定的原终端。用户提交说明后 bot 重启，说明可能被投给新终端。

   应定义绑定审批、原终端及 generation 的控制投递，在现有租约内允许及时发送，并明确它如何影响原回合完成判定；原终端失效时应显式失败，不能自动转交新终端。还需规定 stop、退群、删群之后，附言不得自行重启被取消的群讨论。

4. **提示词转义规则实际是恒等替换，结束标签仍可注入。**

   [design.md:768](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:768) 原文确实是：

   > `JSON.stringify` 之后再把 `<` 转成 `<`

   `JSON.stringify` 不会转义 `<`，因此正文中的 `</crew-turn>` 会原样保留。群名、目标、人设又出现在非 JSON 的提示段落里，“同样转义”也没有明确其换行边界。

   必须写出实际编码规则，例如将 `<` 编码为字面量 `\u003c`，并对所有动态字段使用明确的结构化编码。当前文字无法满足 10.12 的结束标签防伪测试。

5. **决策回答只恢复卡片，未恢复或显式标记尚未执行的回答。**

   [design.md:740](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:740) 修复了“回答消息已落盘、卡片未更新”的窗口，但仍可能发生：

   回答落盘 → 卡片更新 → Server 在入队或开启讨论前崩溃。

   重启后卡片显示已回答，同 clientId 重试返回成功，但 DM 没有投递、群也没有讨论；若当时尚未建立 cycle，现有重启中断提示也覆盖不到它。

   需要持久化回答的处理状态，并明确恢复策略。不必恢复正在执行的讨论，但必须区分“尚未派发”和“可能已经派发”，保证前者可恢复或明确提示用户继续，后者不被自动重复执行。幂等校验还应绑定原 need 和回答内容，不能仅按 clientId 返回任意既有消息。

6. **成员生效规则缺少快照；删 bot 后转 DM 与 P1 生命周期冲突。**

   [design.md:658](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:658) 要求新增成员下次讨论生效，但 10.6 每轮从当前成员重算，未定义 cycle 成员快照。讨论中新增成员后，下一轮的“全体成员”或新 @ 就可能选中它。应明确候选范围为“开启时成员快照 ∩ 当前有效成员”。

   [design.md:777](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:777) 又将移除成员与删 bot 合并，承诺其后续消息转 DM；P1 的 [deleteBot()](/Users/zhengxiwan/ide-workspace/icrew/packages/server/src/core/crew.ts:241) 会杀终端、清 outbox、归档 DM、删除 runtime，后续 pull 直接退出。这项承诺无法沿用现有删除语义实现。

   必须拆开退群和删 bot：删 bot 要么明确终止并停止收件，要么另行设计保留收件上下文与归档接收路径。

7. **“带上全部未处理用户消息”与实际提示词窗口冲突。**

   [design.md:697](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:697) 要求接替讨论携带全部未处理用户消息；但 10.8 只固定保留第一条 trigger，其余最多 24 条、8000 字，超出删除较早消息。

   用户连续发来多条指令，当前 bot 随后产生足够多消息，就可能把中间尚未处理的用户约束挤掉，包括“暂停部署”等限制。用户消息已被接受，却没有进入实际执行上下文。

   应将全部待处理用户消息作为受保护请求集合，单独裁剪 bot 历史；超过总预算时明确停止或请求用户整理，不能静默丢弃。用户消息何时算“已处理”也需要确定的水位规则。

需先修改
# 第二稿评审：agy（2026-12-10）

## Crew P2a 实现规格（第二稿）第二轮评审（agy）

> 评审范围：`docs/design.md` 第 10 节（第二稿，lines 591–811），对照第一轮评审原文 `docs/reviews/p2a-spec-review.md` 及 P1 现有代码。

---

## 一、第一轮「必须改」逐条核对

### codex 第一轮「必须改」（10 项）
1. **原子调度器（DM 与群共用）** — **部分解决**
   - 10.5 已统一为 per-bot 调度器、FIFO 排队、同步检查并独占租约；但 `turn` 超过最近一次 DM 返回的 `turn` 这一安静条件，在用户对 DM 执行「打断（interrupt）」等不递增 `turn` 的路径下会**永久锁死**该 bot 的后续群回合（见下文问题 1）。
2. **终端代次、发送结果未知、断线及超时状态机** — **部分解决**
   - 10.6 已绑定 `{terminal, baselineTurn}`、区分 `failed`/`unknown`/`timeout`、对 `unknown` 不重发、超时后本讨论不再派发；但漏了终端进入 `status.state === 'error'` 时的退出处理（否则干等 20 分钟超时），且未排除跨讨论遗留 outbox 混入新回合（见下文问题 2、5）。
3. **`flushOutbox()` 入库屏障** — **已解决**
   - 10.6 第 4 步明确了屏障语义、续批、失败处理及不持会话写锁。
4. **独立 `turn` 关联与计数** — **部分解决**
   - 10.6 改为回合窗口内入库计数 + 单回合 6 条硬限，省去 CLI 传 `turnId`，整体可行；但跨讨论时若上一次超时/断线遗留的 outbox 尚未拉取，会在新回合里被拉入并误算成新回合 `spoke`（见下文问题 5）。
5. **审批说明不广播群聊 + `need` 结束当前执行** — **部分解决**
   - 10.7 已要求提示词在 `need` 后结束处理；10.9 已明确群内拒绝说明不开启普通群讨论、改为「追加回合」。但「插到队列最前面」与 10.6 结束条件（`stopping`/`superseding`/`spoken ≥ 10`/第 3 轮末）冲突，会导致拒绝说明被静默丢弃（见下文问题 3）。
6. **确定性 round/turn/候选/接替/预算算法** — **已解决**
   - 10.1 统一了术语，10.6 明确每轮次重算、`superseding` 单槽合并与第一条未处理消息作为 `triggerMessageId`、`stop` 清理待接替与取消等待、10 条为派发上限、`need` 结束讨论，并砍掉了软提及和中文词重合度。
7. **提示词结构化来源边界** — **部分解决**
   - 10.8 已改用逐行 JSON 对象（`from`/`trust`/`text`）、保留触发消息、转义群名/目标/人设；但第 768 行有笔误「把 `<` 转成 `<`」，漏了实际转义形式 `\u003c`（见下文问题 6）。
8. **决策回答认证、原子性、崩溃恢复、幂等** — **已解决**
   - 10.1/10.3/10.7 明确复用用户认证、校验归属与选项完全匹配、同 `clientId` 幂等返回 200、同会话串行写入与启动时按 `replyTo` 补齐 `answer`。
9. **成员变更/删 bot/删群即时失效** — **部分解决**
   - 10.9 已明确立即移出候选、generation 失效、迟到消息 `redirectedFrom` 转 DM、删群审批迁回 DM；但 10.2 `RoomChat.members` 写成 `1–6 个`，与删掉最后一个 bot 后变成 0 成员自相矛盾，会导致前端校验丢包（见下文问题 4）。
10. **前端所需状态与 SSE 复用** — **部分解决**
    - 10.2 已补全 `triggerMessageId`、`superseding`、`current.phase/waitUntil`、`results`、`answeredAt`、`{answer, need}` 返回值、群用户消息无 `delivery`、`discriminatedUnion`；但第二稿新增的 10.10/10.11「未升级 bot 灰掉提示重启」在 10.2 对外 `Bot` 模型里**漏了字段**（见下文问题 4）。

### agy 第一轮「必须改」（7 项）
1. **回合锁与 DM 撞车、`hc` 终态判定** — **部分解决**（调度器已统一、10.6 改为认 `turn` 事件自带 `state`；剩余 `lastDmSentTurn` 死锁与 P1 `RealHerdr` 未透传 `turn.state`，见问题 1、2）。
2. **`pullAndWait` 立即拉取屏障** — **已解决**（10.6 第 4 步 `flushOutbox(bot)`）。
3. **群审批「拒绝并说明」冲突与超时归属** — **部分解决**（归属已明确，追加回合会被讨论结束条件截断丢失，见问题 3）。
4. **术语混淆、失败重试矛盾、`need` 暂停、接替合并** — **已解决**。
5. **`outbox` 多行 `option:` 注入与 `agentArgv` 放行** — **已解决**（10.4 全面补齐）。
6. **跨 bot Prompt 注入、`need` 信任洗白、bot `@全体`** — **部分解决**（10.6 限制 bot 不认 `@全体`、10.8 逐行 JSON 与 `need` 回答只放选项原文；仅剩第 768 行 `<` 转义笔误，见问题 6）。
7. **前端 4 项契约缺口** — **部分解决**（原有 4 项全已补齐，但第二稿新引入的 `briefVersion` 未暴露到对外 `Bot` 且 `RoomChat.members` 下限 1 与删 bot 冲突，见问题 4）。

---

## 二、第二稿仍存在的影响正确性 / 契约 / 可实现性的问题

### 问题 1（正确性 / 死锁）：`turn > lastDmSentTurn` 在 DM 被打断或未递增 `turn` 时会永久饿死群回合
- **位置**：`docs/design.md:687-688`
- **推理**：
  - 10.5 规定群回合必须满足「状态 `idle/done`，并且 `turn` 已经超过最近一次 DM 投递返回的 turn」。
  - 反例：用户给 Fixer 发了一条 DM（`terminal.send` 返回 `turn = 5`，记下 `lastDmSentTurn = 5`）→ Fixer 进入 `working` → 用户点击「打断（`POST /api/bots/:id/interrupt`）」。此时终端回到 `idle`，但 **`turn` 并不一定会递增**（P1 `FakeHerdr.interrupt` 在 `fake.ts:229-235` 以及真实终端中断时 `turn` 保持 `5`）。此后 `rt.turn > lastDmSentTurn`（`5 > 5`）永远为假，Fixer 在所有群里的回合都会被永久卡在 `waiting` 直到 10 分钟超时！
  - 此外，若用户在 DM 发送 Claude Code 内置命令（如 `/status`）或触发 API 报错返回 `error` 而未触发 `turn` 事件，也会出现同类死锁。
- **改法**：`lastDmSentTurn`（建议改为 `pendingDmTurn: number | null`）不仅在 `turn > pendingDmTurn` 时清空，还必须在以下时机清空：`interruptBot` 成功后、终端重启/重新接回后、或观察到 `status` 从 `working` 回到 `idle/done/error` 后（以及 `terminal.send` 返回 `started === false` 且已处于 `idle/done` 时）。

### 问题 2（正确性 / 与 P1 代码实现缺口）：群回合 `working` 期间未处理 `status.state === 'error'`；P1 `HcEvent` 尚无 `turn.state`
- **位置**：`docs/design.md:719-722`；对照 `packages/server/src/herdr/types.ts:38`、`packages/server/src/herdr/real.ts:320-322`、`packages/server/src/herdr/fake.ts:368`
- **推理**：
  1. 10.6 第 719–722 行只列了 `blocked`、终端换了/结束/机器断线、20 分钟超时。若 bot 在群回合中遇到 Claude API 错误（`status.state === 'error'`，如 403 / ECONNRESET），不会收到 `state: done` 的 `turn` 事件，该回合会白白锁住 bot 和整个群 **20 分钟**直到 `timeout`。
  2. 另外说明一个 P1 现状：`packages/server/src/herdr/types.ts:38` 的 `HcEvent`（`{ type: 'turn'; address: string; turn: number }`）及 `real.ts:321`、`fake.ts:368` 目前都**没有解析/透传 `data.state`**（虽然真实 `hc` 事件样本 `hc-events-claude-lifecycle.jsonl:9` 确实带有 `data.state: "done"`）。开工时需同步扩展 `HcEvent` 的 `turn` 类型，同时确认真实 `hc` 在 `idle` 与 `error` 时 `turn` 事件的 `data.state` 取值。
- **改法**：10.6 第 3 步明确 `status.state === 'error'` 时本回合直接以 `failed` 结束（释放租约、发 notice），避免干等 20 分钟；并在实现清单中注明扩展 `HcEvent.turn` 携带 `state`。

### 问题 3（正确性 / 丢用户指令）：群内审批「拒绝并说明」插队到 `queue` 最前面，会被讨论结束条件静默丢弃
- **位置**：`docs/design.md:707-710`、`775-776`
- **推理**：
  - 10.9 第 776 行写：「当前讨论还在进行 → 插到队列最前面、紧接着它刚结束的回合；讨论已经结束 → 开一次只有它的讨论」。
  - 看 10.6 第 707–710 行的结束条件检查顺序：当前回合一结束，先检查 `stopping` / `superseding` / `need` / `spoken ≥ 10` / 第 3 轮结束。如果用户刚在群里点了「拒绝并说明（note）」，而此时讨论刚好处于 `superseding`（或 `spoken` 已满 10 条、或这是第 3 轮最后一人），插在 `queue` 最前面的「追加回合」会**直接被讨论结束跳过，用户的纠正指令被静默丢弃**！
  - 同时，这条附言消息（`replyTo: 'approval:<id>'`，`from.kind = 'user'`）写入群后，必须明确**它不触发 10.6 第 696 行的 `superseding`**，否则它会自己把自己所在的那轮讨论置成 `superseding` 从而取消插队。
- **改法**：明确两点：① `replyTo: 'approval:<id>'` 的附言消息不触发普通群消息的「开启/接替讨论」逻辑；② 只要群没被删且用户没在提交附言之后点 `stop`，该附言对应的「追加回合」**不受 `spoken ≥ 10` / 3 轮上限限制，必须执行一次**（若当前讨论因 `superseding` 即将切换，可在新讨论里将该 bot 排第一位并带上该附言；若因其他原因结束，则按「讨论已结束」分支开一次只有它的单回合讨论）。

### 问题 4（契约缺口 / 会导致前端报错或丢事件）：`Bot` 缺少升级状态字段；`RoomChat.members` 下限 `1` 与删 bot 归零矛盾
- **位置**：`docs/design.md:608-618`、`777-778`、`785`、`789`；对照 `packages/web/src/lib/sse.ts:74`
- **推理**：
  1. 10.10/10.11 要求前端在新建群和群设置时把未升级的 bot 灰掉并提示「重启这个 bot 以启用群聊」，但 10.2 的对外 `Bot` 模型里**没有新增 `roomsEnabled: boolean`（或 `briefVersion: number` + 最低版本常量）**，前端拿不到这个状态。
  2. 10.2 第 615 行规定 `RoomChat.members` 为「`1–6 个`」，但 10.9 第 777–778 行允许在删 bot 时把它从所有群移除。若一个 1 人群的唯一 bot 被删除，`members` 会变成 `[]`（0 个）。如果 `packages/shared` 按 10.2 把 `RoomChat.members` 的 zod schema 写成 `.min(1).max(6)`，前端 `sse.ts:74` 用 `ServerEvent.safeParse` 校验时会**直接丢弃该 `chat.upsert` 事件**（且 `GET /api/chats` 返回结构与 schema 违背）；同时第二稿删掉了第一稿里「0 成员群发消息返回 notice『群里还没有 bot』而不开讨论」的规则。
- **改法**：
  - 在 10.2 的 `Bot` 增加 `roomsEnabled: boolean`（由 Server 按 `briefVersion >= CURRENT_BRIEF_VERSION` 计算，前端直接用，不硬编码版本号）；
  - 区分请求与模型：`CreateRoomRequest.members` 和 `PATCH`（若传 `members`）为 `1–6 个`；`RoomChat.members` 允许 **`0–6 个`**，并恢复「0 成员群发消息不开启讨论、发 notice 提示群里还没有成员」的规则。

### 问题 5（正确性）：跨讨论时，上一次超时遗留的 outbox 文件可能在新回合窗口被误计为新回合发言
- **位置**：`docs/design.md:722-727`
- **推理**：
  - 10.6 第 725–726 行通过「回合窗口（从发提示到屏障完成）内入库条数 > 0」判定 `spoke`，前提是「超时的回合之后不再派回合，不会和下一个回合重叠」。
  - 这个前提只在**同一次讨论（cycle）内**成立。当该 bot 在**讨论 1** 超时（之后后台继续跑完并往 outbox 写了一条迟到消息，尚未被 60s sweep 拉走），随后用户发新消息开启**讨论 2**，调度器拿到租约进入讨论 2 的新回合：若此时才拉出讨论 1 遗留的 outbox 文件，就会落入讨论 2 的回合窗口，导致即使讨论 2 里 bot 执行了 `crew pass` 也会被误判为 `spoke`（并占用讨论 2 的单回合 6 条配额）。
- **改法**：10.6 第 2 步拿到租约、**`terminal.send` 之前**先执行一次 `flushOutbox(bot)`（把该 bot 之前遗留的 outbox 全部入库清掉），再开始记录本回合的入库计数。成本极低（目录通常为空，一次很快），可彻底杜绝跨讨论串账。

### 问题 6（安全 / 规格笔误）：10.8 转义规则笔误 + `redirectedFrom` 归属判断需持久化记录
- **位置**：`docs/design.md:678`、`768`
- **推理**：
  1. 10.8 第 768 行写：「`JSON.stringify` 之后再把 `<` 转成 `<`」——明显是笔误（把 `<` 转成 `<` 是空操作），应写明为 **`\u003c`**（JSON 合法转义，确保正文里绝不会出现 `</crew-turn`）。
  2. 10.4 第 678 行规定「曾经所在、已退出或已删除的群」的消息转进 DM（`redirectedFrom`），「其它 → `rejected/`」。但删群后目录已移到 `archive/`，若只在内存里记历史群归属，Server 重启后就无法区分「曾经加入过的群」和「从未加入过的别人的群」（后者允许转进 DM 或被误拒）。
- **改法**：修正第 768 行为 `把 < 转成 \u003c`；在 10.4 补一句实现约定：在 `StoredBot`（或 `config`）里记录该 bot 加入过的群 id 集合（最多几十字节），重启后依然能准确区分「曾经所在的群」与非法 `chat`。

---

## 结论

第二稿整体架构已经非常扎实，绝大多数第一轮的核心问题（统一调度器、`flushOutbox` 屏障、确定性讨论算法、结构化 JSON 历史、多选项防注入、`RoomCycle` 前端状态等）都已经妥善解决。只需把上面 6 个具体点（`lastDmSentTurn` 中断死锁、`error` 态处理与 `HcEvent.turn.state`、审批附言不被结束条件丢弃、`Bot.roomsEnabled` 与 `RoomChat.members` 允许 0、回合前先 `flushOutbox`、第 768 行 `\u003c` 笔误）在文档里补清，即可无阻力开工。

需先修改

# 第三稿评审：codex（2026-12-10）

第三稿已解决多数第二轮问题，但仍有执行隔离和用户请求遗漏的缺口。以下是只读静态评审；未修改文件、未运行测试。

**第二稿评审逐条核对**

编号对应两份第二稿评审各自提出的实质问题。

| codex 第二轮意见 | 状态 | 第三稿核对结果 |
|---|---|---|
| 1. 旧消息污染新回合 | 已解决 | 增加 `cycleId/turnId` 标记，历史及无标记消息不计数、不产生资格。 |
| 2. 租约释放与执行结束混淆 | 部分 | 已分离终端占用与租约，并补充事件 state；断线、重启后的占用对账仍不充分，见问题 1。 |
| 3. 审批说明等待死锁及发错终端 | 部分 | 已改成立即发送并绑定终端；按键期间的完成竞态、租约已结束后的附言仍缺规则，见问题 2。 |
| 4. 转义无效 | 已解决 | 明确字面量 Unicode 转义，所有动态字段使用结构化编码。 |
| 5. 回答落盘后未执行的恢复 | 部分 | DM 恢复与群 `/continue` 已补；水位提前推进仍留下未派发即失去恢复入口的窗口，见问题 3。 |
| 6. 成员快照及删 bot 生命周期 | 已解决 | 快照与当前成员取交集；删 bot 明确沿用 P1，不再承诺删除后收件。 |
| 7. 全部用户请求保留 | 部分 | 已独立保护请求集合；超限仍截断用户正文，见问题 5。 |

| agy 第二轮意见 | 状态 | 第三稿核对结果 |
|---|---|---|
| 1. DM 不递增 turn 导致永久占用 | 部分 | 中断、error、60 秒解除均已补；60 秒判定缺少状态新鲜度保证，见问题 1。 |
| 2. error 退出及 `HcEvent.turn.state` | 已解决 | 已明确 error 失败退出，并要求修改 RealHerdr、FakeHerdr 和事件类型。 |
| 3. 审批附言被结束条件吞掉 | 部分 | 已取消追加回合，绕过轮次上限；尚有发送竞态与后续广播问题，见问题 2、4。 |
| 4. 升级字段及空群契约 | 已解决 | 已增加 `roomsEnabled`，区分模型允许 0 成员与请求要求 1–6 成员。 |
| 5. 回合前清理遗留 outbox | 已解决 | 已增加前置屏障，且消息关联不再仅依赖入库时间。 |
| 6. 转义及历史群归属持久化 | 部分 | 转义已解决，`pastRooms` 已持久化；50 个上限与持续入群、迟到消息的保证冲突，见问题 6。 |

**仍需修改的实质问题**

1. **不能用“60 秒没有观测到 working”证明终端没有执行。**

   [10.5](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:702) 允许凭状态与 turn 连续 60 秒不变解除占用。但 P1 的 RPC 与事件订阅是两条独立连接：提示已送达、RPC 响应丢失，同时事件流断开时，缓存可能一直停在 idle，实际 Agent 正在执行。60 秒后另一群便可能复用终端、覆盖标记。

   重启只对 `working` 重建占用也不完整：旧执行可能处于 blocked，或者发送已发生但尚未上报 working。

   **缺少：**send 发起前预留占用；unknown 使用发送前基线；事件流失联期间暂停空闲计时，恢复后重新对账。重启接回的 blocked、发送归属不明等状态也必须保守隔离，不能仅凭缓存安静放行。

2. **审批附言必须在按 No 之前保留执行权，并覆盖原租约已结束的情形。**

   [10.9](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:808) 规定“发之前”标记等附言，但 P1 的 [`Approvals.resolve()`](/Users/zhengxiwan/ide-workspace/icrew/packages/server/src/core/approvals.ts:214) 是先等待按键完成，再把 note 返回给 Crew。按 No 引起的结束事件可以在这期间到达，原回合已进入收尾，之后才冻结已经太晚。

   此外，群回合超时后租约已释放，原审批仍可能可操作；此时“它本来就是当前租约的持有者”不成立。删群把审批迁到 DM 后，沿用普通 DM 投递还可能把说明交给新终端。

   **缺少：**按键前原子保留原执行上下文；附言作为同一调度器内的专用控制操作；超时、迁移后继续保留原终端绑定。附言明确未发送、结果未知时也要规定退出及占用处理，不能一直停在“等附言”。

3. **`handledThroughSeq` 在首次派发前推进，会使尚未执行的请求失去 `/continue` 入口。**

   [10.6](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:719) 在开启讨论时就推进并持久化水位。反例：答案落盘 → 开启讨论并推进水位 → 仍在等待 bot，尚未发送 → Server 崩溃。重启清空 cycle 后，没有 `seq > handledThroughSeq` 的消息，`/continue` 无法接回这条答案。

   这与“不恢复正在执行的讨论”不同：此时一次执行都未发生。

   **缺少：**持久化区分“已纳入待派发讨论”和“可能已经派发”。尚未派发的请求必须保留继续入口；可能已派发的请求显式中断，避免自动重复执行。

4. **审批附言会被后续普通讨论重新广播。**

   [待处理定义](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:719) 包括水位之后的所有用户消息，而审批附言也是显示在群里的用户消息。它虽然不立即开启或接替讨论，下一次普通消息到来时，却仍会进入所有候选人的“受保护请求”。

   例如只对 Fixer 的审批附言“改用另一种方式执行”，随后可能被送给 Reviewer，重新出现第二轮要求避免的广播问题。提问者已退群时“只记录答案、不开讨论”的分支也有同类遗漏。

   **缺少：**区分可触发群讨论的请求与绑定对象的控制消息；后者不能仅因 `from=user` 就进入全群待处理集合。其发送结果应单独记录。

5. **“受保护请求”仍允许截掉用户限制，而且超限算法不完整。**

   [10.8](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:801) 在总长超过 16000 字时截断单条消息。用户正文末尾的“不要部署”“仅分析”可能被删掉，Agent 随即执行；发 notice 无法补回已经缺失的限制。

   多条短消息合计超限时，也没有“单条过长”的消息可截，当前规则无法确定如何处理。

   **缺少：**超限时在派发前暂停，请用户整理或明确拆分；不能截断用户指令后继续执行，也不能先将这些请求推进到已接手水位。

6. **`pastRooms` 的 50 个上限没有可满足现有承诺的处理规则。**

   [10.4](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:689) 要求入群时记录，同时最多保留 50 个；群 ID 删除后不复用。第 51 次加入不同群时，淘汰旧 ID 会使该群迟到消息从“转 DM、不丢”变为非法消息；不淘汰则违反上限。

   **缺少：**选择不丢历史的持久化集合，或明确达到上限后拒绝新增归属。不能无声淘汰仍用于收件判断的记录。

回合标记文件、拉取屏障、事件 state 扩展及新增模型字段，都能在 P1 架构上实现；当前阻碍是上述状态与恢复契约，而非底层缺少能力。

需先修改
# 第三稿评审：agy（2026-12-10）

## Crew P2a 实现规格（第三稿）第三轮评审（agy）

> 评审范围：`docs/design.md` 第 10 节（第三稿，lines 591–855），对照第二轮评审原文 `docs/reviews/p2a-spec-review.md` 与 P1 现有代码及 `hc schema`。

---

## 一、第二轮评审问题逐条核对

### codex 第二轮（7 条）
1. **独立回合关联，防旧消息污染新讨论** — **已解决**
   - 10.4 + 10.6 新增 `~/.crew/turn/<botId>` 回合标记（已核实 `hc schema`：`file.write` 自动建目录且整文件原子替换，无半写窗口），CLI 自动带 `turn: <cycleId> <turnId>`，旧回合或无标记消息标 `current: false`、不计入当前回合与 `@` 资格。
2. **终端占用与解除条件、终态状态机、扩展 `HcEvent.turn.state`** — **已解决**
   - 10.5 明确终端占用按终端地址记录、准入看占用不看瞬时 `status`（兼容 `done → turn(done) → status null`）、补全全部解除条件（`turn` 事件、`interrupt`、`error`、终端换/结束、连续 60 秒非 working/blocked），`unknown`/超时/重启 `working` 均保守保持占用，并明确同步改 RealHerdr/FakeHerdr 的 `HcEvent.turn.state`。
3. **审批「拒绝并说明」防死锁、绑定原终端、不受 stop/删群重启** — **已解决**（附一处开工时需注意的时序细节，见下文第 2 点）
   - 10.9 改为审批按键后立即向原终端发送、更新 `baselineTurn` 继续原回合、原终端失效直接 `failed` 不转发新终端、stop/删群/退群后不开启新讨论。
4. **提示词转义恒等替换笔误 & 动态字段编码** — **已解决**
   - 10.8 明确 `JSON.stringify` 后把 `<`/`>` 替换为 `\u003c`/`\u003e`，群名、目标、成员、人设全部改走单行 JSON 同规则编码。
5. **决策回答落盘后开讨论前崩溃的恢复 & 幂等绑定** — **已解决**
   - 10.3 明确同 `clientId` + 同卡片 + 同内容返回 200、内容不同 400 `VALIDATION`；10.7 明确 DM 走 P1 投递状态机、群走 `handledThroughSeq` + `/continue` 手动继续。
6. **成员快照 & 删 bot 不转 DM** — **已解决**
   - 10.2 `RoomCycle.members` 记录开启时快照，候选范围 = 快照 ∩ 当前成员；10.4/10.9 拆开「移除成员」和「删 bot」，删 bot 沿用 P1 语义不再收件。
7. **全部待处理用户消息受保护** — **已解决**
   - 10.2/10.6/10.8 用 `handledThroughSeq` 界定待处理用户消息并全部保留（独立 16000 字上限与截断 notice），不被 24 条 / 8000 字历史窗口挤掉。

### agy 第二轮（6 条）
1. **`turn > lastDmSentTurn` 中断死锁** — **已解决**（10.5 统一由终端占用 + `interrupt`/`error`/60 秒兜底解除）。
2. **`status.state === 'error'` 干等 20 分钟 & `HcEvent.turn.state`** — **已解决**（10.6 第 3 步 `error` → `failed`，10.5 明确扩展 `HcEvent.turn.state`）。
3. **群审批附言被结束条件丢弃 / 触发 `superseding`** — **已解决**（10.9 改为原回合内立即发送，不触发 `superseding`、不受 3 轮/10 条上限限制）。
4. **`Bot.roomsEnabled` & `RoomChat.members` 允许 0 成员** — **已解决**（10.2 已补 `Bot.roomsEnabled`，`RoomChat.members` 改为 `0–6 个` 并补回空群 notice）。
5. **跨讨论遗留 outbox 串账** — **已解决**（10.6 第 2 步拿到租约后先 `flushOutbox(bot)` 再写回合标记，再叠加回合标记双保险）。
6. **10.8 `<` 转义笔误 & `pastRooms` 持久化** — **已解决**（10.8 改为 `\u003c`/`\u003e`，10.4 明确 `StoredBot.pastRooms` 持久化最多 50 个）。

---

## 二、新机制检查：两处开工实现时顺手补清的小点（不阻塞开工）

第三稿新增的 6 套机制（`~/.crew/turn/<botId>`、终端占用与解除、审批附言立即发送、`handledThroughSeq` + `/continue`、受保护请求、`pastRooms`）整体自洽、无架构硬伤，在 P1 代码和 `hc` 能力上均可直接落地。只有两处很小的实现/契约细节，建议写代码时一并带上：

1. **前端展示「继续讨论（`/continue`）」的判断依据（契约小补）**
   - **位置**：`design.md:617`、`669`、`719-721`、`828-836`
   - **原因**：`RoomChat` 的 `lastSeq` 包含 bot 回复和系统 notice（讨论正常结束后 `lastSeq > handledThroughSeq` 几乎永远成立），仅靠 `handledThroughSeq` 与 `lastSeq` 前端无法直接知道是否存在未处理用户消息从而显示「继续讨论」按钮；另外 10.9 的审批附言（`from.kind: 'user'`、`replyTo: 'approval:<id>'`）也不应算作 `seq > handledThroughSeq` 的待处理群讨论消息。
   - **做法**：在 `RoomChat` 增加一个派生字段 `pendingUserCount: number`（服务端按 `from.kind === 'user' && !replyTo?.startsWith('approval:') && seq > handledThroughSeq` 计数，类似 P1 的 `unread`），前端只需判断 `chat.cycle === null && chat.pendingUserCount > 0` 即可准确显示「继续讨论」按钮（同时 `/continue` 在已有讨论或 `pendingUserCount === 0` 时幂等返回当前 `RoomChat` 即可）。

2. **群审批「等附言」标记须在 `hc.keys` 之前置位**
   - **位置**：`design.md:808-810`
   - **原因**：10.9 写「按键成功后立即发……发之前先把这个回合标成『等附言』」。由于 `hc.keys` 自身会等待最多约 3 秒安静期（4.5 第 208 行），按 No 后终端可能在 `hc.keys` RPC **返回之前**就发出 `turn(done)`；如果等到 `hc.keys` 返回后、`terminal.send(note)` 前才置位「等附言」，回合可能已经提前结束并释放租约。
   - **做法**：当 `resolveApproval` 携带非空 `note` 且目标审批属于活跃群回合时，在调用 `hc.keys` **之前**就置位「等附言」，并在 `hc.keys` 失败/卡片 `expired` 或 `terminal.send(note)` 结束后的 `finally` 中清除标记，确保既不提前收尾也不会永久挂起。

---

## 结论

前两轮所有高危并发、安全、恢复与前端契约问题均已妥善闭环，整体设计干净稳健；上述两点在改 `packages/shared` 与 `packages/server` 时直接顺手落实即可，无需再走一轮规格评审。

可以开工

# 第四稿核对：codex（2026-12-10）

仅核对第三轮 codex 的 6 条及其修订影响；未修改任何文件。

1. **未解决：终端占用隔离。**  
   已补发送前预留、unknown 使用发送前基线、断流暂停计时和重连快照。但[10.5](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:713)重启时仍主要按快照状态判断：发送已发生、尚未上报 working、Server 随即崩溃，接回快照仍为 idle 时，无法识别发送归属不明。**缺少持久化的发送中／结果未知记录及重启隔离规则**，不能仅凭 idle 快照放行。

2. **未解决：审批附言的完整执行权。**  
   [10.9](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:818)已补活跃回合在按键前冻结、原终端绑定及失败退出。但原回合已超时或审批迁到 DM 的分支只规定“按一次普通的占用处理”，没有明确在 **hc.keys 之前**原子保留控制操作的执行权。按 No 解除 blocked 后，普通调度可能先发送新工作，附言随后直接插入。**缺少覆盖这些分支的按键前独占，以及与普通队列的互斥规则。**

3. **未解决：首次派发前崩溃仍会丢继续入口。**  
   [10.6](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:726)仍要求先推进水位并落盘，再发送提示。两步之间崩溃，请求尚未发送，却已不再待处理，与同段承诺及恢复测试矛盾。**缺少持久化的待派发／可能已派发状态与恢复规则**；仅把推进时机移到 send 前不能关闭这个窗口。

4. **未解决：控制消息仍可能进入其他 bot 的提示。**  
   [讨论请求定义](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:724)已排除审批附言和提问者退群后的回答，解决了受保护请求集合的广播问题。但[10.8](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:794)的“其他新消息”未排除它们，[候选算法](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:733)也仍扫描范围内的用户消息。**缺少历史提示及 @ 资格的同一过滤规则**，否则控制内容仍可能广播、影响候选人。

5. **已解决。**  
   [10.8](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:809)明确永不截断，合计超限则不开讨论、不推进水位，并提供显式丢弃入口。无需再补；对应修订未发现新的正确性问题。

6. **已解决。**  
   [10.4](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:692)改为群侧持久化 `formerMembers`，随归档保留且无数量上限，消除了第 51 个归属的淘汰冲突。无需再补；对应修订未发现新的正确性问题。

需先修改