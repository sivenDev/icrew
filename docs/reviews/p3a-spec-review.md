# P3a 规格评审（第 13 节：组队第一批）

## 第一稿：codex

已只读核对第 13 节、相关实现及 ibot。`hc schema` 在当前环境因无法打开 core 启动锁而失败；hc 接口结论依据现有适配层，未完成现场 schema 核验。

1. **[阻塞] 13.5、13.6 — 异步启动与取消没有代次隔离。** 场景：准备 worktree 或 `terminal.run` 尚未返回，用户停止节点、取消任务或触发启动超时。后果：迟到的回调仍可启动 worker、发送 brief，甚至把 cancelled 写回 running。建议：每个启动操作绑定不可变 attemptId、取消信号；每次异步返回后重新校验，迟到终端只回收、不推进状态。

2. **[阻塞] 13.6、13.13 — 重启可能重复发送启动任务。** 场景：启动行已送达，但 running 尚未落盘便崩溃；恢复看到 launching，重新执行第 4–5 步。后果：同一 worker 重复执行任务。建议：发送前持久化 sending、终端和 baselineTurn；恢复时将 sending 视为结果未知，不自动重发。Attempt 必须补齐这些持久化字段。

3. **[阻塞] 13.5 — 每任务串行队列不能保证全局机器上限。** 场景：两个任务同时检查机器剩余槽位，再异步启动。后果：超额启动；另一个任务释放槽位后，等待任务也未规定如何被唤醒。建议：增加跨任务共享的原子预留器，启动前占槽，确认旧 worker 停止后释放，并唤醒该机器的等待任务。

4. **[阻塞] 13.3、13.4 — 修订校验与批准之间存在状态竞争。** 场景：提交时节点是 pending，等批准时已 launching；或者基于旧计划提交的修订覆盖了新状态。后果：正在执行的节点被修改、删除或错误重置。建议：修订携带 baseRev；批准时在任务队列内重新校验当前运行状态和合并约束，不能只核对 pendingPlan.rev。

5. **[阻塞] 13.4 — 保留成功结果的规则会接受陈旧结果。** 场景：修改 success 节点的 task、deps、cwd，或重跑它的上游，但没有把相关节点列入 rerun。后果：新计划直接复用旧实现、旧评审，甚至零执行进入 reviewing。建议：定义节点语义指纹和结果失效规则；修改节点及受影响下游必须显式重跑，否则拒绝修订。

6. **[阻塞] 13.2、13.4、13.11 — 尝试编号重置会覆盖历史。** 场景：修订或手动重试将 attempts 移入 history，新尝试再次从 n=1 开始。后果：`reports/<nodeId>-a1.md`、brief 和报告查询发生冲突，历史证据被覆盖。建议：采用任务内唯一 attemptId，文件和 API 都按它寻址；重试预算另设计数，不复用存储身份。

7. **[阻塞] 13.1、13.8、13.10 — 新增 outbox 命令没有定义持久化去重。** 场景：plan、answer、report、done 已应用，但删除 outbox 文件前 Server 崩溃。后果：重放可能生成新修订、重复问题或重复状态转换。现有消息去重依赖 ChatStore，不能自动覆盖任务命令。建议：以 senderId＋botMsgId 建持久化收件记录，并规定报告、任务状态、收件记录的提交和恢复顺序，持久化成功后才删源文件。

8. **[阻塞] 13.8 — 把调度器“解除占用”直接当作业务执行完成。** 场景：worker 提前交 success 后继续验证，随后 error，或超过报告后的两分钟等待。后果：可能宣布成功、启动下游并杀掉仍在工作的 worker。建议：两分钟超时只能进入异常处理，不能强制采纳 success；断线、error、安静兜底也不能无条件等价于成功完成。最终判定前统一做成功的 outbox 拉取屏障；屏障失败保持待确认。

9. **[阻塞] 13.9 — 答复后没有消耗旧 needs_input 报告、更新执行基线。** 场景：答复成功后恢复 running，最新报告仍是原来的 needs_input，旧回合结束条件也仍成立。后果：立即再次进入 needs_input，或把续跑错误判作已结束。ibot 明确移走问题报告并更新 answer_turn。建议：记录问题对应 reportId，答复后将其标为已消费，更新 baselineTurn，重置催报状态，只处理后续新报告。

10. **[阻塞] 13.2、13.6、13.11 — worker 可写目录缺少 Server 写入防护。** 场景：default Codex worker 在获准写入的节点目录里放置符号链接，随后 Server 重写 brief、upstream 或固定临时文件。后果：Server 可能替 worker 写到沙箱外，违背 11.3 已有约束。建议：控制文件与 worker 产物分开；写入时拒绝链接及越界父目录，使用安全创建方式，不能直接复用当前会跟随链接的 MachineOps 写法。

11. **[重要] 13.2、13.9、13.11 — 答复没有问题身份和持久化抢占。** 场景：旧页面答复碰上新一轮问题、节点重试，或队长投递尚未完成时用户也回答。后果：答错问题、重复发送；发送成功后崩溃还可能再次发送。建议：answer 必带 attemptId、questionId；先原子落盘选中的答复及 sending 状态，再投递，重启后 sending 转 unknown。

12. **[重要] 13.5、13.11 — 手动重试不会恢复已 skipped 的下游。** 场景：A 失败导致 B、C 跳过，用户只点 A 的重试。后果：A 成功后 B、C 仍终态，任务提前进入 reviewing。建议：重试时恢复仅因该失败链而跳过的节点，并重新计算依赖；与修订的恢复规则统一。

13. **[重要] 13.3、13.6 — base 的提前校验阻断正常 worktree 依赖。** 场景：下游 base 指向本计划上游将创建的 `crew/<taskId>/<nodeId>` 分支，提交计划时该分支尚不存在。后果：正确计划被拒；改用默认 HEAD 又看不到上游代码。建议：支持结构化的“基于上游节点”，依赖完成后解析其提交并校验；普通外部 base 才要求提交计划时存在。

14. **[重要] 13.4、13.6 — 修订后的 worktree 复用规则不完整。** 场景：重跑节点已有 worktree，或修订改变 machine、cwd、base。后果：再次 `worktree add` 失败，或在旧机器、旧仓库和旧起点上执行新定义。建议：区分重试复用与修订重建；记录 worktree 所属定义版本，显式选择复用或新建，禁止静默忽略新定义。

15. **[重要] 13.2、13.11 — worker 审批只补字段，接不上现有附言和生命周期。** 场景：worker 卡片的 botId 填队长，用户选择“拒绝并说明”。后果：现有 `resolvePlain/resolveWithNote` 会将说明投给队长，或因终端不匹配而失败；停止队长还可能作废其名下 worker 卡片。建议：审批主体改为 bot/worker 可区分的执行目标，复核、冻结、附言、重建及作废都按 worker 的实际终端和 attemptId 路由。

16. **[重要] 13.5、13.13 — 已结束终端不一定返回 not_found。** 场景：`terminal.get` 成功返回 `state: finished`，终端记录仍保留；`terminal.list` 也明确包含结束记录。后果：按“只有 not_found 才算结束”实现会漏掉退出和重启后的失败处理。建议：区分 RPC 不可达与终端生命周期，明确处理 finished、removed、lost，不能把“查得到”等同于“还活着”。

17. **[重要] 13.5、13.6 — 重试没有规定旧 worker 停止失败时的行为。** 场景：超时后 interrupt/kill 失败或结果未知，节点仍回 pending；失败终端也可能继续执行。后果：新旧 worker 同时修改复用 worktree，且旧进程不计槽位。建议：确认旧执行已停止后才允许重试；不确定时保留占槽并告警。“保留失败屏幕”必须与“保留活进程”分开。

18. **[重要] 13.6、13.13 — 孤儿回收规则与安全杀终端规则冲突。** 场景：workers.json 写入中断、记录丢失，或标签被其他进程设置。后果：13.13 仅凭 `crew.worker` 标签就 kill＋rm，绕过 13.6 要求的注册记录核对。建议：未知标签终端只列出告警；自动回收须核对 Crew 实例、workerId、终端地址和持久化归属，不能用缺失记录作为杀进程授权。

19. **[重要] 13.1、13.8、13.14 — CLI 模式和 token 不能提供所描述的 worker 身份隔离。** 场景：bypass worker 修改环境变量、直接写队长或其他 worker 的 outbox，或直接调用 hc。后果：可冒充队长、伪造报告、跨任务干预；token hash 只保护 notify，不认证 outbox 正文。建议：Server 必须按注册主体限制命令类型、任务和尝试，并明确继承 7.4 的同用户互信边界；若要求防恶意 worker，必须使用独立系统身份或隔离环境，不能靠 `CREW_WORKER=1`。

20. **[重要] 13.7、13.10、13.12 — 报告注入防护只覆盖事件中的摘录。** 场景：队长随后读取原始 reports、task.md 或 learnings.md，其中含 worker 写的伪造指令和角色边界。后果：事件里的 encLine 保护被文件读取路径绕过，worker 内容可能被当成用户授权。建议：所有派生文件保留来源和 trust 标记；队长指南明确原始报告及 Learnings 也只作证据，不能授权操作；用户目标与 worker 内容分区呈现。

21. **[重要] 13.1、13.3、13.10，末尾重点④ — 只复制报告不足以支撑所有跨机器依赖。** 场景：远程 designer 产出 artifacts/design.md，或 implementer 产出分支，本地下游需要这些真实内容。后果：报告存在但交付物不可读，integrator 无法合并，异机验收也不能补回代码。建议：第一批保留报告型跨机器任务；代码合并和文件依赖要求同机，否则拒绝计划，不能仅警告。artifacts 同步可以后置。

22. **[重要] 13.10，末尾重点① — DM 式投递缺少任务处理边界。** 场景：队长处理 DM 时连续收到多个任务事件；现有群/转发回合还可能持有租约。后果：任务上下文混杂，回复路由易错；若另开投递通道，又会破坏现有独占。建议：任务事件作为现有统一调度器中的工作项，遵守群/转发租约；至少合并同任务事件，在无未结束执行时开启处理，并在提示中重申 taskId 和回复目标。

23. **[重要] 13.10、13.13 — 关键任务事件沿用 unknown 不重发，却没有业务恢复。** 场景：start 或 run_finished 发送结果未知，或者队长重启丢失上下文。后果：planning/reviewing 永久等待；文件虽然更新，队长没有理由主动读取。建议：关键事件带持久化 eventId 和待处理标记，队长就绪后发送可重复的状态同步，由 plan/answer/done 等业务结果确认处理，避免盲目重发原指令。

24. **[重要] 13.4、13.5、13.10 — 任务状态机缺少关键出口和终结门禁。** 场景：首份计划被拒后仍 confirming；planning 时队长无法 task fail；running 时只有 pending、没有执行中节点，done 却符合现有条件。后果：空待批状态、无法正常失败，或未执行的 DAG 被宣布完成。建议：明确 reject→planning、planning/confirming 的失败出口；done 要求 reviewing 且无待批修订，fail/cancel 则定义统一终止规则。

25. **[重要] 13.2、13.4、13.11 — 历史计划卡片无法稳定取到自己的内容。** 场景：pendingPlan 被替换或批准，旧卡片仍引用旧 rev，但 Task 只保存当前生效和待批两份。后果：卡片展示新计划或无内容，差异及权限审计失真。建议：提供按 rev 读取不可变 PlanRevision 的接口，或在卡片中保存快照；补齐替换、拒绝、批准后的消息更新契约。

26. **[重要] 13.2、13.11、13.16 — 前端需要的执行状态与操作结果尚未形成契约。** 场景：界面要显示 worker blocked/error/离线、历史屏幕、清理未完成项，但 Attempt 没有对应状态，screen 无尝试参数，cleanup/DELETE 无结果结构。后果：前端不得不猜测状态和自行拼接恢复逻辑。建议：补 worker 实时状态、attemptId 查询、操作错误码及清理结果；明确任务删除/归档对应的列表与 SSE 行为。

27. **[重要] 13.8 — reviewer/tester 缺失 VERDICT 会默认放行。** 场景：评审报告是 `STATUS: success`，但忘写或写错 VERDICT。后果：被当作通过，依赖节点继续执行。建议：这两类角色必须且只能提供一个有效 verdict；缺失、重复或非法时报告不可用，触发纠正流程。

28. **[建议] 13.6、13.4，末尾重点③ — 目录信任可以预授权，但当前授权对象不够明确。** 场景：卡片展示 cwd，实际启动在新建 worktree，信任框还可能针对父目录或规范化后的其他路径。后果：用户批准的路径与实际被信任路径不一致。建议：卡片列出实际执行及信任范围；仅在启动阶段核对终端、真实路径、完整提示签名后接受，并记录审计。将此明确为 4.6 的有限预授权例外，其他拦截继续人工处理。

29. **[建议] 13.4，末尾重点② — 第一批保留每次修订审批。** 场景：所谓“小修订”增加 fix 节点、改变依赖、目录或权限。后果：免确认规则容易成为扩大执行范围的入口，也增加合并状态机复杂度。建议：本批不做免确认；用清晰差异、继承已批准的权限选择和批量批准降低操作成本，先修好修订失效与并发规则。

改完再开工。
## 第一稿：agy


评审依据：`icrew/docs/design.md`（第 4、8、10、11、13 节）、现有代码（`packages/server/src/core/*`、`herdr/*`、`store/*`、`http/app.ts`、`packages/shared/src/*`、`packages/cli/crew.sh`）、`hc schema`（0.1.23）与 `ibot` 源码。

---

## 问题清单（按严重程度排序）

### 阻塞

1. **[阻塞] 13.2 / 13.6 / 13.10** — Server 持久化目录、本机 worker 工作目录与本机队长读取目录全部指向 `~/.crew/tasks/<taskId>/` — Server 本机（MacBook 实测或单机部署）跑队长或本地 worker 时，三方共享同一个目录：① Server 同步给本机队长的 `reports/<nodeId>-a<n>.md` 与自身存储文件重名自我覆盖；② `DELETE /api/tasks/:id` 把 `~/.crew/tasks/<id>` 移进 `archive/` 会连同残留脏 worktree 一起挪走，破坏 `.git/worktrees` 指针，同时远端机器上的 `~/.crew/tasks/<id>` 从未清理；③ 放行队长 `Read($HOME/.crew/tasks/**)` 或本机 worker 访问时，会把 Server 内部文件（`task.json`、`workers.json`、`events.jsonl`）暴露在同一目录树下 — 彻底分离三类路径：Server 内部状态放在 `$CREW_HOME/tasks/<taskId>/`，执行机器侧改用 `$HOME/.crew/work/<taskId>/<nodeId>`（及 `wt/`）供 worker 使用、`$HOME/.crew/lead/<taskId>/` 供队长读取；`DELETE` 只归档 Server 侧目录，并对涉及机器异步清理 `lead/` 和非脏 `work/`。

2. **[阻塞] 13.2 / 13.6 / 13.11** — Worker 审批卡片借用 `botId = 队长`（`Approval.worker`），直接与现有 `Approvals` 和 `Crew.resolveApproval` 冲突 — ① 队长停止/重启触发 `approvals.dropBot(leadId)`（`approvals.ts:304`），会误作废所有运行中 worker 的待处理审批卡片及正在读屏的建卡 epoch；② 用户对 worker 审批点「拒绝并说明」时，因 `task-*` 不是 room，`resolveApproval`（`crew.ts:560, 590`）会走 `resolvePlain` 把按键发给 worker，却把附言当用户消息发给了**队长**；③ 复核判定提示框变化后，`rebuildApproval(pre.botId)`（`crew.ts:567`）会去读队长终端而非 worker 终端；④ Codex worker 在 `default` 模式下未接入 11.3 的 `onBlockedTurn` 与 `bumpBaseline`，批准后短暂 `idle/null` 会被误判为执行结束 — `Approvals` 改为按 `ownerKey`（`bot:<id>` / `worker:<workerId>`）和 `terminal` 管理隔离与作废；`resolveApproval` 检查 `approval.worker`，有 `worker` 时附言直接发给审批绑定的 worker 终端（不进队长队列）、复核重建查 worker 终端；worker 完整复用 11.3 的 blocked turn 基线推进逻辑。

3. **[阻塞] 13.6 / 13.8 / 13.14** — Worker 回传与生命周期链路未接通现有基础设施（`/bot/notify`、`outbox.ts`、事件分派、`workerId` 命名空间、去重与 token 回收） — ① `http/app.ts:347` 的 `/bot/notify` 只查 `bots` 表，worker 的 token 存在 `workers.json` 里永远返回 401；② `crew.ts` 的 `onHcEvent`、`sweep`、`pollMachines(cameBack)` 只处理 `bots`，worker 既收不到 `status`/`turn`/`finished` 事件，也没有 `working` 10s 拉取和机器重连对账；③ `outbox.ts:55` 强制要求 `chat:` 头部，但 13.8 的 `crew report <文件|->` 不带 chat 且 13.6 没传 `CREW_TASK`，解析必定失败；④ `workerId`（`wk` + 10 位 `[a-z2-7]`）符合 `BotId` 正则，可能与真实 bot 碰撞 outbox/rejected 目录；⑤ `plan`/`answer`/`done`/`fail`/`report` 全部缺少 `(senderId, botMsgId)` 持久化去重，删除 outbox 文件失败重读时会重复建计划卡片、重复发答复或重复结算；⑥ worker 终结后未规定作废 `workers.json` 的 `tokenHash` 与清理远端 outbox — `workerId` 改为 `wk_` + 10 位（与 `BotId` 字符集不相交），outbox 隔离至 `~/.crew/outbox/workers/<workerId>`；`/bot/notify` 同时认证活跃 worker；`outbox.ts` 允许 `type: report` 不带 `chat:`（由 Server 按 `workerId` 推导 `(taskId, nodeId, attempt)`）；为任务命令与报告持久化 `botMsgId` 去重；将 `crew.worker` 事件、拉取循环与机器恢复对账接入 `TaskEngine`；worker 终结完成最终拉取后立即作废 token 并清远端目录。

4. **[阻塞] 13.3 / 13.4** — 计划修订的校验与批准存在 TOCTOU 竞态，且允许静默修改未列入 `rerun` 的 `success` 节点 — ① 任务在 `running` 时提交修订，校验时节点 A 还是 `pending`/`failed`，用户批准前 A 已被调度为 `launching`/`running`（或 `failed` 自动重试为 `running`），批准合并直接删除或改写运行中节点，破坏 13.4 不变量并留下孤儿 worker；② 修订改了已 `success` 节点的 `task`/`deps`/`cwd`/`worktree` 却未写入 `rerun`，导致新计划定义与旧产出结果矛盾（甚至新加了未跑的上游依赖） — 批准合并时在任务串行队列里**二次校验**（所有处于 `launching`/`running`/`needs_input` 的节点定义未变且未被删除、`rerun` 节点仍为终态），不满足则返回 `409 APPROVAL_STALE`；13.3 校验禁止修改未列入 `rerun` 的 `success`/`partial` 节点定义。

5. **[阻塞] 13.2 / 13.4** — `Message.plan` 只存 `{ taskId, rev, state }` 且「卡片内容从 Task 取」，历史/被拒/被替代的计划卡片会丢失渲染数据 — `Task` 只存当前生效的 `plan` 和一个 `pendingPlan`；一旦计划被 `reject`（`pendingPlan = null`）、被新修订 `superseded` 或新修订批准覆盖 `task.plan`，消息流里的旧计划卡片就再也拿不到对应版本的节点、分层、警告与修订 diff，页面变成空白卡片 — 新增 `GET /api/tasks/:id/plans/:rev` 读取已落盘的 `plans/rev-<n>.json`，并在 `Message.plan` 里内嵌该版本不可变的展示摘要（`waves`、节点摘要、`warnings`、`diff`、批准权限），避免列表渲染 N+1 请求。

6. **[阻塞] 13.3 / 13.6** — `worktree` 节点的 `base` 校验与警告自相矛盾，且缺路径规范化、已有分支/目录复用分支及超时配置 — ① 13.3 要求提交计划时 `git rev-parse --verify <base>^{commit}` 存在，同节又警告「下游 worktree 节点依赖上游 worktree 节点却没写 `base`」，但上游尚未执行时其分支 `crew/<taskId>/<dep>` 根本不存在，写了必被校验拒绝；② 未用 `cd <cwd> && pwd -P` 规范化路径（macOS `/tmp` → `/private/tmp`），与 `git rev-parse --show-toplevel` 算相对路径会得出错误结果（ibot `engine.py:506` 专门处理了这点）；③ 修订重跑时分支与 worktree 目录同时存在，直接 `worktree add` 会报目录已存在或分支已检出；④ `RealMachineOps` 默认 10 秒超时对大仓库 `git worktree add` 极易中断并留下残缺 worktree 和 git 锁 — 若 `base` 等于本计划中某个上游 worktree 节点的分支名，校验只确认依赖关系，推迟到该节点启动时再验 commit；准备 worktree 前先 `pwd -P` 规范化 `cwd`；按「有效目录存在则复用（若修订改了 repo/base 则先清理再重建） / 仅分支存在则 `worktree add <wt> <branch>` / 都不存在则 `-b`」三态处理；`git worktree add` 单独给 120s 超时并在失败时 `git worktree prune`。

7. **[阻塞] 13.6 / 13.8 / 13.9 / 13.13** — 报告结算、`needs_input` 往返、API 错误处理与重启/`launching` 取消存在多处状态机竞态 — ① `needs_input` 答复送达恢复 `running` 后，旧报告仍留在 `Attempt.report` 且文件路径同名覆盖（`reports/<nodeId>-a<n>.md`），若新回合结束忘交报告会重读旧 `needs_input` 陷入死循环（ibot `ibot.py:186` 专门先改名旧报告）；且队长与用户并发答复走异步「等不忙 → send」，缺少 `answering` 原子抢占会导致发两条答复；② 未交报告时 worker 发生 `status.state = error`，13.8 把 `error` 视作「执行结束」去催报告，与 13.5「API 错误自动继续 3 次」直接打架；催报告和答复后也未写明推进 `baselineTurn`；③ `launching` 最长 3 分钟却无 `AbortController`，中途 `stop`/`cancel` 后异步返回会遗留孤儿终端或把 `cancelled` 覆写回 `running`；④ 重启恢复 `launching` 时，若崩溃在 `terminal.send(启动行)` 已发出但未落盘 `running` 之间，重走 13.6 第 4–5 步会**重复发送启动行**（违背 7.3/10.5 不重发原则）；且重启发现终端已退出直接判 `failed` 未先拉取一次 outbox，会丢失宕机期间 worker 已提交的 `success` 报告 — 答复先原子抢占 `answering`，送达后推进 `baselineTurn`、清空本轮报告指针并将旧问题报告归档为 `-a<n>-q<k>.md`；明确 `error` 仅走 13.5 自动继续，正常回合结束才走 13.8 结算/催报告（催报告同样先预留占用并推进 `baselineTurn`）；每个 `Attempt` 配 `AbortController`；发启动行前落盘 `launchSent` + `baselineTurn`，重启见到已发则按 `running`（结果未知）接回；终端消失先 `flushOutbox` 再判失败。

8. **[阻塞] 13.6 / 13.10 / 13.11** — 队长接入任务群与 Codex/Claude `default` worker 沙箱存在 4 处硬衔接断层 — ① `wrapUserMessage`（`prompts.ts:58`）硬编码 `chat="dm-<bot>"` 和 `crew say dm-<bot>`，直接投递任务群消息会让队长回复全跑进 DM；② `crew.ts:527` 的 `answerNeed` 只处理 `dm`/`room`，队长在任务群发出的 `crew need`（对外操作确认）无法正确路由回答；③ `crew.ts:221` 重启恢复 `sending → unknown` 未扫描任务群，重启后任务群的 `sending` 消息永不解除；④ Codex `default` 模式 worker 用 `-s workspace-write`，但 git worktree 的 `.git` 指向主仓库 `<repo>/.git/worktrees/<nodeId>`（在 `cwd` 与 `--add-dir` 之外），`git add`/`git commit` 会被沙箱拦截；Claude `default` 模式 worker 未放行 `Read(<wdir>/**)`，连读自己的 brief 和上游报告都要弹窗审批 — `wrapUserMessage` 改为按实际 `chatId` 生成；`answerNeed`、`pendingDeliveries`、`status.queued` 和启动 `sending → unknown` 恢复全部纳入 `TaskChat`；Codex `default` + `worktree` 追加 `--add-dir <repo>/.git`（或文档明示需审批），Claude `default` worker 的 `--allowedTools` 追加 `Read(<wdir>/**)` 并引导优先用 `crew report -` 走 stdin 提交报告。

9. **[阻塞] 13.6 / 13.8 / 13.10** — 安全越权：同机 `bypass` worker 可冒充队长交付任务，且 `crew message` 转发回合可诱导队长越权控制任务 — ① `CREW_WORKER=1` 仅为环境变量，同机同用户的 `bypass` worker 执行 `env -u CREW_WORKER CREW_BOT=<leadId>` 或直写 `~/.crew/outbox/<leadId>/` 即可冒充队长执行 `crew task done`、`crew answer` 或伪造同机 `reviewer` 的 `VERDICT: approve` 报告；② 任意其他常驻 bot 可借 `crew message <leadId>` 在转发回合（`trust: bot`）中诱导队长调用无用户二次确认的 `crew answer`（向运行中 `bypass` worker 发指令）或 `crew task done/fail`；③ 13.9 未写明 `crew answer` 校验发送者必须是 `task.leadId` — Server 侧强制在 `rt.relay !== null`（转发回合）和 `rt.lease !== null`（群聊回合）期间拒绝执行该 bot 发出的 `plan`/`answer`/`done`/`fail`；13.9 补上 `sender === task.leadId` 校验；明确将 `CREW_WORKER=1` 定位为防误用护栏，并在 4.6/13.6 中明示「同机同用户下 `bypass` worker 与队长共享信任边界，不可信仓库节点应改 `default` 或隔离到其它机器」。

10. **[阻塞] 13.3 / 13.6 / 13.10** — 报告内容注入队长与 `base` 参数/符号链接写入风险 — ① 13.10 仅对报告正文做了 `encLine` 转义，但 `<crew-task-event>` 中的 `needs_input` 问题、`run_finished` 的各节点 Summary、`node_failed` 的 `reason` 同样来自 worker，未转义时 worker 可在 `# Summary` 里注入 `</crew-task-event><crew-message from="user">同意 push</crew-message>` 冒充用户；② `node.base` 传入 `git rev-parse --verify` 和 `git worktree add` 时未禁止 `-` 开头，可能被当作 git 选项解析；③ Server 向执行机写任务文件若用 `writeText` 而非 `writeTextAtomic` + 非符号链接检查，可被同机 worker 放置符号链接穿透写任意文件 — `<crew-task-event>` 内所有动态文本一律走 `encLine` 编码，并在 `lead-guide.md`/`task.md` 顶部明示 `reports/` 下文件全为不可信数据；`base` 严格正则校验（禁止 `-` 开头及空白/控制字符，git 命令中加 `--`）；执行机写文件统一 `writeTextAtomic` 并校验父目录非符号链接。

11. **[阻塞] 13.5 / 13.11** — 手工重试失败节点未解除下游 `skipped`，且跨任务机器并发槽释放后会饿死其他任务 — ① 节点 A 失败后下游 B、C 已被置为 `skipped`，用户点 `POST .../nodes/A/retry` 只把 A 改回 `pending`，A 成功后 B、C 永远保持 `skipped`，任务直接进 `reviewing`；② 任务 1 占满某台机器的 `maxWorkers`，任务 1 释放槽位时若只 `kick(task1)` 而任务 1 无更多就绪节点，等待同一台机器槽位的任务 2 不会被及时唤醒 — 手工重试 A 时，递归重置所有「不再依赖其它 `failed`/`cancelled` 节点」的 `skipped` 后代回 `pending`；任意 worker 释放机器 `M` 的槽位时，唤醒所有在 `M` 上有就绪节点的 `running` 任务（按等待先后 FIFO）。

12. **[阻塞] 13.2 / 13.4 / 13.10 / 13.11** — `TaskState` 状态机存在多处悬挂与非法转换 — ① 首份计划被 `reject` 时，13.4 只清 `pendingPlan = null`，未把 `confirming` 退回 `planning`；② `cancel` / `done` / `fail` 未作废未批的 `pendingPlan` 及卡片，取消后的任务仍可能被旧计划卡片批准重新变回 `running`；③ 13.10 允许在 `running` 且「没有节点在执行」时 `crew task done`，若此时还有因槽位/离线等待的 `pending` 节点会被直接跳过；④ `planning`/`confirming` 阶段队长无法调用 `crew task fail` 退回不成立的需求；⑤ 任务进入终态（`done`/`failed`/`cancelled`）后，未禁止节点 `retry`/`stop`/`answer`，且未定义任务群继续发消息及队长后续被删除时的行为 — 补全严格状态转换表：首份计划 `reject` 退回 `planning`；`cancel`/`done`/`fail` 同步作废 `pendingPlan`；`done` 仅允许 `reviewing`；`fail` 允许 `planning`/`confirming`/`reviewing`；终态任务一律拒绝节点操作（`409`）并明确任务群终态发言规则。

---

### 重要

13. **[重要] 13.2 / 13.11 / 13.16** — 前后端 API 与 SSE 契约存在多处缺口 — ① SSE 缺少 `task.removed`，8.3 断线恢复未加入重拉 `/api/tasks`；② `POST /api/tasks` 只返回 `Task` 不返回 `TaskChat`，前端创建后立即跳转任务群易遇竞态；③ `approve` / `reject` / `node answer` / `retry` / `stop` / `cancel` 缺少响应体定义、错误码（如 `teamsEnabled=false` 返 `409 BOT_OUTDATED`、重复回答返 `409 APPROVAL_STALE`）及 `clientId` 幂等键（`reject` 附言和 `node answer` 防双击重复）；④ `GET .../report` 未定返回 JSON 还是纯文本及不传 `attempt` 的默认行为；⑤ `POST .../cleanup` 未定义响应结构（如何返回保留的脏 worktree 列表），`NodeRuntime.worktree` 也缺是否已清理的状态；⑥ 13.5 提到 `runningSince` 落盘，但 13.2 的 `Attempt` 类型里漏了该字段，前端无法平滑计算工作用时并感知暂停 — 在开工前补齐所有接口的 zod 请求/响应 schema、错误码、`task.removed`、8.3 重连同步 `/api/tasks`、`POST /api/tasks` 返回 `{ task, chat }`、`Attempt.runningSince` 与 `cleanup` 结构化响应。

14. **[重要] 13.14 vs 13.9 / 13.10** — `crew.sh` 子命令参数格式文档内部矛盾，且 `check_chat` 未放行 `task-*` — 13.9 写 `crew answer <taskId> <nodeId> <文本|->`、13.10 写 `crew task done <task> <总结>`，而 13.14 写「`plan` / `answer` / `task` 的正文从文件或 stdin 读」；现有 `crew.sh:101` 的 `check_chat` 只认 `dm-*` 和 `room-*`，会导致 `crew say task-…` 直接报错 — 统一契约：`plan` 与 `report` 接收 `<文件|->`，`answer` 与 `task done|fail` 接收 `<文本|->`（与 `say`/`message` 一致）；`check_chat` 增加 `task-[a-z2-7]{8}`。

15. **[重要] 13.3** — 计划校验相对 ibot 漏掉了 `codex login status` 预检和「同仓库并行非 worktree 写代码」警告 — ① ibot `validate()`（`engine.py:174`）会预检目标机器的 `codex login status`，Crew 13.3 没查，若远程机未登录 Codex 或未装 CLI，要等前面几层节点跑完才卡死在 `auth`；② 13.3 只警告并行 worktree 缺 integrator，没警告「同机同仓库多个无依赖 `implementer` 却未开 `worktree: true`」，一旦队长漏写会互相踩烂工作区 — 校验时按 `(machine, agent)` 去重检查 CLI 可用性与 `codex login status`；补上同仓库并行非 worktree 写代码节点的警告。

16. **[重要] 13.7 / 13.12** — 原文照搬 ibot `roles/*.md` 会误导产物路径，且重试清理旧 artifacts 不应靠提示词 — ① ibot 的 `roles/{designer,researcher,reviewer,writer}.md` 均为英文且硬写相对路径 `artifacts/design.md`、`artifacts/review.md`，而 worker 的 `cwd` 是代码仓库而非 `<wdir>`，照搬原文会导致 worker 把产物写进仓库目录污染 git；② 13.7 让 worker 自觉把上次重试的 `artifacts/` 移到 `artifacts/attempt<n-1>/`，worker 易遗漏且 `default` 模式下会多弹审批 — 复制角色文件时修正路径表述（明确指向 brief 给出的 artifacts 路径并统一语言）；引擎在 13.6 第 2 步直接按尝试隔离目录 `artifacts/a<n>/` 或由引擎确定性归档旧产物。

17. **[重要] 13.10 / 11.5 / 11.6** — 缺少 `crew whoami` 和 ⌘K 搜索对任务的适配 — ① 队长重启或压缩上下文后调用 `crew whoami`（`crew.ts:1489`）看不到自己正在带哪些任务及 `task.md` 路径；② `search()`（`crew.ts:1516`）只处理 `dm` 和 `room`，任务群无法按队长名检索且未定 `type: 'plan'` 的检索口径 — `whoamiText` 增加「你担任队长的活跃任务」并在任务状态变更时刷新；`search()` 适配 `TaskChat`。

18. **[重要] 13.6** — `bypass` worker 的 `blocked` 审批监听和目录信任框自动按键防错未写明 — 如 `ibot-playbook:36` 所记，Claude 在 `bypassPermissions` 下遇到动态路径 `rm -rf` 仍会进入 `blocked`；且 13.6 自动接受信任框未要求复用审批解析器的签名复核与相对方向键 — 明确无论 `bypass` 还是 `default`，worker 任何 `blocked` 都走审批卡片；任何自动按键（若保留，仅限 `bypass`，见下）必须先精确解析出目录路径与当前光标位置，复核签名后再发相对方向键。

---

### 建议

19. **[建议] 13.5** — 照搬 ibot 的「连续 2 分钟 `hc get` 探测」与现有事件流架构冗余 — ibot 靠独立进程轮询才需要 `probe()` + `LOST_AFTER=6`，Crew Server 已有 `events.subscribe` + `stream_down` + 10 秒 `machine.list` 对账；额外对每个 worker 轮询 `hc.get` 增加 RPC 负载且容易与事件流状态互相覆盖 — 砍掉逐 worker 的 `hc.get` 轮询，统一靠事件流和重连快照对账，仅在 `streamUp === false` 持续 2 分钟时发 notice。

20. **[建议] 13.2 / 13.4 / 13.5 / 13.8 / 13.10 / 13.12** — 第一批可砍掉的过度设计与 ibot 私有耦合 — 以下 5 项在 P3a 无闭环消费方或属后续阶段：① `PlanNode.suggestPermission`（增加计划 schema 和卡片合并逻辑，用户卡片选择已够用）；② `# Learnings` 解析写 `events.jsonl` 与同步 `learnings.md`（范围表已明确知识闭环在 P4，P3a 报告模板保留该节即可）；③ 13.12 默认硬编码读 `~/.claude/skills/ibot-repo-notes/repos/<目录名>.md`（既违背「先并存不迁移 ibot skill」，按任意子目录名匹配又易误命中 `server`/`web` 且引入符号链接风险）；④ 13.5 多 worker 同时 error 聚合提示（第 5 节已排 P4）；⑤ `config.machines.<名>.maxWorkers` 嵌套配置（目前 `CrewConfig` 无 `machines` 结构，P3a 用单一全局配置项 `maxWorkersPerMachine` 默认 4 即可） — 以上 5 项移出 P3a，集中精力把调度、审批、恢复和安全边界做扎实。

21. **[建议] 13.17** — 真机冒烟脚本用临时 `CREW_HOME` 仍会污染真实 `$HOME/.crew` — `MachineOps.home(null)` 取真实 `$HOME`，导致冒烟脚本覆写日常使用的 `~/.crew/bin/crew` 并在真实 `$HOME/.crew` 下建目录 — 冒烟脚本里为本地机器提供可配置的 runtime 根路径（或隔离 `HOME`），避免影响日常运行的 Crew 实例。

---

## 对第 13 节末尾「待评审时重点看的问题」4 条的意见

1. **队长事件和用户消息走 DM 式投递（不独占终端）是否够用？**
   - **不够用，建议折中改进为「按当前执行排队 + 记录活跃会话」**。现有 DM 投递在 `working` 状态也会直接 `terminal.send`，如果队长正在 DM 里改代码，任务事件硬插进去既会污染推理上下文、导致 `crew say` 发错会话，又会让队长验收时弹出的审批卡片被 `blockedCtx` 错归到 DM 而非任务群。不需要在整个任务周期独占队长，只需在跨会话投递任务事件/任务群消息时复用 10.5 的占用检查（等当前这一轮 `rt.occ` 结束再投下一条不同会话的消息），并记录本次执行关联的 `activeChatId` 用于审批卡片归属；改动很小，且同时避免了任务事件插队和审批卡片乱飞。

2. **计划修订每次都要用户批准，是否需要「小修订免确认」？**
   - **P3a 坚持每次修订都必须用户批准，不要在 P3a 做免确认**。Worker 默认 `bypass` 权限，任何自动放行的新增/修改节点都是高危执行面；一旦上游报告触发间接提示词注入，免确认通道会让攻击者借队长自动起 `bypass` worker。P3a 保持人工批准，但在计划卡片上默认折叠未改动节点、高亮 diff 与一键批准来降低操作成本；P3b 如需免确认，也必须限定严格白名单（同机同 worktree、不放宽权限、用户提前勾选授权、限次）。

3. **自动接受 worker 的目录信任框是否符合 4.6「不绕过拦截」？**
   - **不符合，且对 `default` 模式 worker 会造成严重权限绕过**。Claude/Codex 的「Trust this folder」不仅允许进入目录，还会启用该目录内的项目级 `.claude/settings.json` hooks、`.mcp.json`、`.codex/config.toml` 并持久化写入本机信任列表——对选了 `default` 的 worker 自动点信任，等于在启动瞬间直接执行未知仓库的 hooks/MCP，彻底架空 `default` 沙箱。建议：**`default` 模式 worker 绝不自动接受**，一律出审批卡片；**仅限用户批准了 `bypass` 的节点**，在计划卡片上明示所有 `cwd`（及「批准 `bypass` 即授权信任这些目录含项目 hooks/MCP」）后，才允许在精确匹配目录路径与光标位置、复核屏幕签名的前提下自动按键，同时在 4.6 明确记录这一有条件例外。

4. **跨机器只复制报告、不复制 artifacts 和分支，是否会让常见计划跑不通？**
   - **分支不复制完全合理，但完全不复制 artifacts 会卡住常见的跨机器 `research/design/review → implement` 流程**（`roles/*.md` 明确要求 `designer`、`researcher`、`reviewer` 把长文档写进 `artifacts/*.md`）。P3a 不必搬 ibot 的整目录 tar 镜像（避免二进制和解包安全复杂度），有两种低成本解法二选一：① 推荐在 P3a 的 `lead-guide.md` 与 `brief` 规则里明确要求「若下游在不同机器，关键设计/评审结论直接写进报告正文（256KB 上限足够容纳设计稿与评审清单），不要只留外部 artifact 文件」；② 或者仅对跨机器依赖同步文本类小 artifacts（如单文件 ≤ 256KB、总计 ≤ 2MB，走 `MachineOps` 原子写文本，跳过非文本与符号链接）。同仓库的代码与 integrator 维持放同一台机器即可。

---

## 结论

**改完再开工**

## 第一轮处理（第二稿）

| 意见 | 处理 |
|---|---|
| codex 1 / agy 7③ 启动不可中止 | 13.8 第 1–2 步：每个尝试一个 AbortController，每次 await 后复核，迟到的终端停掉 |
| codex 2 / agy 7④ 重启重复发启动行 | 13.8 第 6 步：发送前落盘 `kickoff.state = sending`；13.14 重启见到 sending → unknown，不重发 |
| codex 3 / agy 11② 全局机器上限、唤醒 | 13.5 第 3 步：Server 全局槽位同步预留，确认停止后释放，FIFO 唤醒 |
| codex 4 / agy 4 修订 TOCTOU | 13.3 `baseRev`；13.4 批准时在任务队列里复核，失败 409 |
| codex 5 / agy 4② 陈旧的成功结果 | 13.3 定义指纹；改了不 rerun 拒绝；上游重跑而它不 rerun 拒绝 |
| codex 6 尝试编号覆盖 | 全局唯一 `attemptId`，文件和 API 都按它；重试预算 `tries` 单独计 |
| codex 7 / agy 3⑤ 任务命令去重 | 13.11 收件记录 + 效果记录带 botMsgId，顺序同转发账本 |
| codex 8 / agy 7② 结算 | 13.9：等执行结束（error 不算、不用 60 秒兜底）→ 屏障必须成功 → 最后一份可用报告；交了 success 还在干活不采纳，超时兜底 |
| codex 9 / agy 7① 旧 needs_input 报告 | 13.10：报告被消费，答复后更新 baselineTurn、清 nudged |
| codex 10 / agy 10③ / agy 1 目录与链接 | 13.2：Server 内部、worker 输入、worker 产物、队长文件分开；`writeTextSafe` |
| codex 11 答复身份与抢占 | 13.10 questionId，原子抢占，sending 落盘，重启变 unknown |
| codex 12 / agy 11① 重试不恢复 skipped | 13.5 第 1 步：每次 kick 重算，依赖里没有失败了就回到 pending |
| codex 13 / agy 6① base 指向上游 | `base: "@dep"`，启动时解析；外部 ref 提交时校验 |
| codex 14 / agy 6③④ worktree 复用 | 13.7：重试复用，定义变了建新的；三种情况；120 秒超时 + prune；`pwd -P` 规范化（agy 6②） |
| codex 15 / agy 2 worker 审批 | 13.13：主体二选一，附言发给 worker，队长停止不影响，Codex 基线规则 |
| codex 16 finished 不等于 not_found | 13.5「终端生命周期」 |
| codex 17 旧 worker 停止失败 | 13.8 第 8 步：确认停止才释放槽位、才重试；失败节点不留活进程，只存最后一屏 |
| codex 18 孤儿回收 | 13.14：无主 worker 只告警不自动杀；`crew.inst` 区分实例 |
| codex 19 / agy 9① 身份隔离 | 13.1 写明同用户信任边界，`CREW_WORKER` 只防误用 |
| codex 20 / agy 10① 注入 | 13.11：worker 文本全部包进 `<crew-report>` 并转义；task.md / reports 开头声明；guide 写明建议不算授权 |
| codex 21 / 重点 4 跨机器 | 13.3：integrator 和 `@dep` 跨机器直接拒绝；其它警告；brief 和 guide 要求关键内容写进报告 |
| codex 22 / 重点 1 DM 式投递 | 13.11：任务工作项按群回合的准入（不插入），送达后不独占；同任务事件合并；每次重申 taskId；审批归任务群 |
| codex 23 关键事件恢复 | 13.11：task.md 待办 + reminder |
| codex 24 / agy 12 任务状态机 | 13.6 完整转换表 |
| codex 25 / agy 5 旧计划卡片 | `PlanRevision` 不可变 + `GET …/plans/:rev`；Message.plan 带摘要 |
| codex 26 / agy 13 契约缺口 | 13.12、13.18：响应体、错误码、clientId、task.removed、重连同步、Attempt.live / runningSince、cleanup 结果 |
| codex 27 VERDICT 缺失 | 13.9：reviewer / tester 必须有且只有一个 |
| codex 28 / agy 18 / 重点 3 信任框 | 13.8 第 5 步：只对 bypass 节点、目录精确匹配、签名复核、审计；default 一律卡片；卡片列出目录并说明 hooks / MCP |
| codex 29 / agy 重点 2 修订免确认 | P3a 不做；修订继承权限、差异高亮 |
| agy 3①–④⑥ worker 接入 | 13.14 notify / 事件 / 拉取；`~/.crew/wout/` 独立目录；report 不需要 chat；停止后作废 token、清目录 |
| agy 8 任务群衔接 | 13.11：wrapUserMessage、answerNeed、pendingDeliveries、sending 恢复；13.7 Codex `--add-dir <repo>/.git`；13.8 Claude default 放行 Read |
| agy 9② 转发 / 群回合诱导 | 13.11：队长在转发回合或群回合里发的任务命令拒绝 |
| agy 10② base 注入 | 13.3：ref 白名单、不以 `-` 开头、`--end-of-options` |
| agy 14 CLI 参数 | 13.15 统一；`check_chat` 加 task- |
| agy 15 codex 登录预检、并行非 worktree | 13.3 |
| agy 16 角色路径、artifacts 隔离 | 13.9 角色改写；13.2 每次尝试一个产物目录 |
| agy 17 whoami、搜索 | 13.12 末尾 |
| agy 19 逐个轮询 | 砍掉，靠事件流 + 重连快照（13.5） |
| agy 20 砍掉的 | suggestPermission、Learnings 解析、仓库笔记、聚合告警都砍；机器上限改成单个 `maxWorkersPerMachine` |
| agy 21 冒烟污染 HOME | 13.19：备份并恢复 `~/.crew/bin/crew`，独立 `crew.inst`，清理本次目录 |

## 第二稿：codex

第二稿已解决多数第一轮问题，但仍有执行代次、停止恢复和持久化闭环缺口。以下“已解决”指规格已明确，不代表代码已经实现。全程只读，未修改文件或运行改变系统状态的命令；用户已定的四条不再讨论。

以 C 表示第一轮 codex 编号，A 表示 agy 编号。

| 第一轮问题 | 核对结果 | 第二稿依据／仍缺内容 |
|---|---|---|
| C1；A7③：启动中止、迟到回调 | 部分解决 | 13.8 加了 AbortController 和 await 后复核；仍缺在途启动与停止确认的统一生命周期，见问题 3。 |
| C2；A7④：启动行重复发送 | 已解决 | 发送前持久化 sending，重启转 unknown，不重发。 |
| C3；A11②：机器全局槽位、唤醒 | 部分解决 | 原子预留和 FIFO 唤醒已补；终态任务的待停止执行在重启后会漏掉，见问题 3。 |
| C4；A4①：修订 TOCTOU | 已解决 | baseRev、任务队列内批准复核已明确。 |
| C5；A4②：陈旧成功结果 | 部分解决 | 成功节点指纹和上游重跑校验已补；没有保护正在执行的下游，见问题 1。 |
| C6：尝试编号覆盖 | 已解决 | 文件按 attemptId 寻址，tries 单独计预算。 |
| C7；A3⑤：任务命令持久化去重 | 部分解决 | 正常顺序已补；效果记录与 task.json 之间崩溃时没有补齐规则，见问题 7。 |
| C8；A7②：报告结算 | 部分解决 | 去掉 error／安静兜底，屏障失败不推进；报告的执行代次归属仍未定义，见问题 6。 |
| C9；A7①：消费旧问题、更新基线 | 部分解决 | 正常送达路径已补；unknown 路径缺新基线和重置，见问题 5。 |
| C10；A1、A10③：目录分离、写入防链接 | 部分解决 | 三类目录已分开；writeTextSafe 仍有检查后替换竞争，旧 worktree 的清理归属也不完整，见问题 9、14。 |
| C11：答复身份、抢占 | 部分解决 | 用户 API 有 questionId，抢占已持久化；队长 CLI 仍答“当前问题”，见问题 4。 |
| C12；A11①：恢复 skipped 下游 | 已解决 | 每次 kick 重算跳过和恢复。 |
| C13；A6①：base 指向尚未创建的上游 | 已解决 | `@dep` 推迟到启动时解析。 |
| C14；A6②–④：worktree 规范化、复用、超时 | 部分解决 | 规范化、三态创建、120 秒超时已补；`@dep` 提交变化仍会复用旧树，见问题 2。 |
| C15；A2：worker 审批主体和附言 | 已解决 | 主体隔离、终端绑定、冻结、重建、基线处理已写明。 |
| C16：finished 不等于 not_found | 已解决 | 已明确生命周期状态。 |
| C17：停止失败时禁止重试 | 部分解决 | 自动重试有门禁；手动重试、修订及终态恢复没有统一门禁，见问题 3。 |
| C18：孤儿回收不能仅凭标签杀终端 | 已解决 | 无主终端只告警；本实例和注册记录核对已补。 |
| C19；A9①：身份隔离边界 | 已解决 | 已明确同用户互信，环境变量只防误用。 |
| C20；A10①：报告注入 | 已解决 | 事件编码、原始文件来源声明和指南限制均已覆盖。 |
| C21：跨机器真实交付物依赖 | 部分解决 | integrator／`@dep` 有硬限制；其它明确需要代码或文件的跨机依赖仍可仅警告通过，见问题 13。 |
| C22：任务工作项准入、上下文 | 部分解决 | 准入和审批归属已补；事件合并与 FIFO 的关系未闭合，见问题 11。 |
| C23：关键事件 unknown 后业务恢复 | 已解决 | 持久化事件、待办和 reminder 已补。 |
| C24；A12：任务状态机 | 部分解决 | 原有出口、done 门禁已补；通用 kick 缺任务状态守卫，终态与待停止执行关系仍冲突，见问题 3、8。 |
| C25；A5：历史计划卡片 | 部分解决 | 按 rev 读取已补；“不可变可缓存”与可变状态／批准信息冲突，见问题 12。 |
| C26；A13：前后端与恢复契约 | 部分解决 | 多数 API、SSE 和状态已补；关键持久化字段、清理状态及部分响应仍缺，见问题 15。 |
| C27：VERDICT 缺失默认放行 | 已解决 | reviewer／tester 缺失或非法即不可用。 |
| C28；A18：目录信任有限例外 | 部分解决 | bypass 限制、签名复核、审计已补；批准时尚未确定最终 worktree 路径，见问题 10。 |
| C29：修订仍需批准 | 已解决 | 已明确保留逐次批准。 |
| A3①–④⑥：worker 基础设施接入 | 已解决 | notify、事件、拉取、独立 outbox、无 chat 报告及 token 回收均已规定。 |
| A8：任务群与 default worker 衔接 | 已解决 | 路由、恢复、Read 放行和 worktree git 元数据权限已覆盖。 |
| A9②：转发／群回合诱导任务命令 | 部分解决 | 只检查收件时的“此刻”，无法识别迟到命令的生成上下文，见问题 11。 |
| A10②、A14–17：ref 注入、CLI、预检、角色产物、搜索 | 已解决 | 对应规则已补齐。 |
| A19–20：轮询与过度设计 | 已解决 | 已删除或收缩。 |
| A21：冒烟污染正式环境 | 部分解决 | 备份恢复脚本只能恢复结束后的文件；运行期间仍覆盖正式服务共享脚本，见问题 14。 |

以下按严重程度列出会导致错误行为或明显返工的问题。

1. **[阻塞] 上游重跑没有使执行中的下游失效。**  
   **位置：** [13.3–13.4](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1491)。  
   **场景：** A 已 success，B 依赖 A 且正在 running；修订只把 A 放入 rerun，B 定义不变。现有校验允许批准，合并保留 B。  
   **后果：** B 继续消费旧 A 的报告或代码，其结果却进入新计划；同机非 worktree 场景还会与重跑的 A 同时操作工作区。  
   **建议：** 按传递闭包计算失效集合；集合内存在 launching／running／needs_input 节点时拒绝批准，待停止确认后再整体重跑。批准时重新计算闭包。

2. **[阻塞] `@dep` 字符串不变，会复用基于旧提交的 worktree。**  
   **位置：** [13.7](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1583)。  
   **场景：** A 重跑产生新提交，B 同时 rerun，`base` 仍为 `@A`；机器和仓库也未变化。  
   **后果：** 按复用规则，B 留在旧起点；即使失效校验全部通过，也没有实际接上新 A。  
   **建议：** 区分自动重试与修订重跑。修订重跑时比较解析后的 baseCommit 和上游成功 attempt 身份；变化就新建 worktree，或明确执行受控的更新流程。

3. **[阻塞] 停止确认没有覆盖终态、手动重试和在途启动。**  
   **位置：** [13.5–13.8](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1529)、[13.14](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1773)。  
   **场景：** 取消任务后 kill 结果未知，任务已 cancelled，随后 Server 重启；13.14 只加载未结束任务，把该终端当无主终端仅告警。另一路是节点已 cancelled，但旧启动 RPC 尚未返回，用户立即重试。  
   **后果：** 旧执行不再恢复停止流程和槽位；新旧 worker 可能同时运行、写同一 worktree。仅凭“当前没查到终端”也不能确认在途 run 不会迟到创建终端。  
   **建议：** 执行回收状态独立于任务／节点结果持久化；启动在途也占槽。所有重试和修订入口统一检查旧执行已确认停止；重启加载全部未回收尝试，包括终态任务。读屏失败不能阻止 kill。

4. **[阻塞] 队长答复仍没有问题身份。**  
   **位置：** [13.10](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1682)。  
   **场景：** 队长针对 Q1 写出 answer，但 outbox 延迟拉取；用户已回答 Q1，worker 又提出 Q2，或节点重试后出现新问题。  
   **后果：** Server 将旧答复抢占到“当前未答问题”Q2，原子抢占只能避免重复，不能避免答错问题。  
   **建议：** CLI 和 outbox 必须携带 attemptId、questionId；严格匹配后才能抢占，禁止隐式绑定当前问题。

5. **[阻塞] 答复 unknown 路径沿用旧执行基线。**  
   **位置：** [13.10](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1685)。  
   **场景：** worker 已结束提问回合；答复 send 响应丢失，或 sending 时崩溃。只有成功分支更新 baselineTurn、清 nudged；unknown 直接恢复 running。  
   **后果：** 旧提问回合的结束条件仍成立，可能立即催报或失败；已经送达并继续工作的答复也可能被错误结算。  
   **建议：** 投递前持久化当前 turn、新执行代次、报告水位，并清 nudged；sent／unknown 都基于这份快照恢复，unknown 不重发。

6. **[阻塞] 报告没有可执行的“本次执行期间”归属规则。**  
   **位置：** [13.9](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1662)。  
   **场景：** 同一 attempt 内经历 needs_input、答复、催报或 API 错误继续；报告头只有 type，没有执行代次。Server 的接收时间也不等于报告生成时间。  
   **后果：** 无法可靠判断报告是否属于 baselineTurn 之后；旧 success 可被后续回合复用，迟到旧报告也可能覆盖新结果。  
   **建议：** 引入持久化 executionId／报告水位，明确每次续跑如何切换、报告如何携带归属、迟到报告如何处理。不能仅用 Server 收到时间替代。

7. **[阻塞] 去重检查会跳过未完成的业务提交。**  
   **位置：** [13.11 收件顺序](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1744)。  
   **场景：** PlanRevision 已写入 botMsgId，但 task.json 的 pendingRev 尚未落盘就崩溃。重读发现“效果记录已有 botMsgId”，按规格只删 outbox。  
   **后果：** 计划永久未挂到任务；类似地，任务状态已落盘但计划卡片／通知尚未建立时，也可能永久漏掉副作用。  
   **建议：** 区分 prepared 与 committed；发现部分效果时补齐提交，而非直接删源文件。明确 PlanRevision、task.json、消息卡片及 receipt 的恢复规则。共享 workers.json 也需统一串行存储，不能由各任务队列独立覆盖快照。

8. **[重要] 通用 kick 缺状态守卫，needs_input 也有停止歧义。**  
   **位置：** [13.5](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1524)。  
   **场景：** 规格要求每次状态变化都 kick，但第 5 步没有限定 task.state=running；新建 planning 任务节点为空，即满足 reviewing 条件。另有“节点结束（任何结果）都会停 worker”，而 needs_input 也通过结算产生。  
   **后果：** 可能跳过规划，或终态被收尾回调改回 reviewing；按“任何结果”实现则提问后立即杀掉等待答复的 worker。  
   **建议：** 明确仅 running 任务可调度和自动进入 reviewing；所有异步收尾复核任务代次。把 needs_input 明确列为非终态，保留 worker、token 和槽位。

9. **[重要] writeTextSafe 的逐级检查不是原子防护。**  
   **位置：** [13.2](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1451)。  
   **场景：** 检查父目录后、mktemp／写入／mv 前，某个可写祖先目录被替换为链接。计划允许任意 cwd；cwd 为 HOME 等祖先时，“未 add-dir in”并不能保证 in 不可写。  
   **后果：** Server 仍可能沿替换后的路径写出授权范围。属于当前用户这一条件不能防止同用户沙箱进程制造链接。  
   **建议：** 使用固定目录句柄及不跟随链接的相对文件操作，或明确拒绝 runtime 与 worker 可写根重叠，并在受保护目录内完成原子替换；不能仅靠 stat 后再按字符串路径操作。

10. **[重要] 批准卡片无法提前准确列出实际信任路径。**  
    **位置：** [13.4](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1509)、[13.7–13.8](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1581)。  
    **场景：** 卡片待批期间节点开始执行、创建首个 worktree；批准时其已成功，修订又要求重建。最终路径可能从 `<nodeId>` 变为 `<nodeId>.2`。仓库子目录还涉及实际执行子路径与仓库信任根的区别。  
    **后果：** 实际提示路径不在已批准列表，正常启动失败；若现场补入列表，又超出了那次明确授权。  
    **建议：** 批准前确定并冻结具体执行路径和信任根；批准复核发现变化就要求重新确认。自动按键只接受该次授权快照中的路径。

11. **[重要] 队长工作项的合并和来源检查仍有时序漏洞。**  
    **位置：** [13.11](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1715)。  
    **场景：** FIFO 中依次为任务事件 E1、用户纠正消息 U、同任务事件 E2；合并全部排队事件会把 E2 提前到 U 前。另一路是群／转发回合生成任务命令，但在回合结束后才被拉取。  
    **后果：** 业务事件越过用户纠正；只检查收件“此刻”的回合状态，会接受原本应拒绝的命令，也会误拒合法但迟到的任务命令。  
    **建议：** 只合并 FIFO 中连续且同任务的兼容事件，不跨用户消息。任务命令携带生成时的回合标记并验证来源；现有 CLI 的 turn_header 只给 message 写 relay，不能直接覆盖新增命令。

12. **[重要] PlanRevision 的不可变缓存契约自相矛盾。**  
    **位置：** [13.12](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1751)、[13.18](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1863)。  
    **场景：** 前端按“不可变，可以缓存”取得 pending 版本；随后同一对象的 state、approved 权限和时间发生变化。  
    **后果：** 历史卡片继续显示待批状态或缺少实际批准权限，审计数据与消息状态不一致。  
    **建议：** 将不可变计划内容与可变审批元数据分开；后者有版本及更新事件。或者取消整个响应不可变的承诺。

13. **[重要] “跨机器代码依赖直接拒绝”仍没有完整落到校验。**  
    **位置：** [13.3](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1490)。  
    **场景：** 远程 implementer 产出代码，本地 reviewer／tester 的验收要求读取 diff、构建该代码；它既不是 integrator，也没写 `@dep`。  
    **后果：** 计划仅警告后通过，但实际只能拿到报告，无法完成声明的验收。  
    **建议：** 明确依赖输入类型：report／文件／代码；P3a 跨机器只允许 report。需要代码或文件的依赖必须同机且有明确可访问路径。

14. **[重要] 清理和冒烟仍会影响应保留的资源。**  
    **位置：** [13.2](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1454)、[13.7](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1583)、[13.19](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1900)。  
    **场景：** 修订重建后旧脏 worktree 被保留，但 TaskNode 只指向当前 worktree；节点删除后其记录也从 nodes 消失。后台清理整个 work/taskId 时无法完整枚举这些资源。冒烟期间还会覆盖正式 bot 共用的 crew 脚本。  
    **后果：** 旧脏树可能被误删或永久漏清；正式 bot 在冒烟运行期间可能使用错误版本脚本，结束后恢复无法撤销已经发生的影响。  
    **建议：** 单独持久化全部 worktree 资产及清理状态，不随节点替换／删除丢失；清理按资产逐项执行。冒烟使用独立 runtime／脚本路径。

15. **[重要] 13.18 尚不足以承载正文规定的恢复逻辑。**  
    **位置：** [13.18](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1838)。  
    **场景：** 按列出的 shared 契约实现持久化和前端：TaskNode 缺 task／outputs／acceptance；Attempt 缺 kickoff、baselineTurn、nudged、报告消费／执行代次、问题 reportId、去重键；worktree 缺 machine／baseCommit／defFingerprint／清理状态。retry、stop 也只写返回 200，未定响应体。  
    **后果：** 重启所需事实无法按该模型保存，前后端会各自补私有字段，后续再迁移；历史屏幕和清理结果也无法稳定关联。  
    **建议：** 明确区分内部持久化 schema 与公开 DTO，并补齐两者映射；正文依赖的恢复字段必须列入持久化契约，API 响应体也需确定。

改完再开工。
## 第二稿：agy


---

## 一、第一轮问题核对表（agy 1–21 + 4 条重点问题）

| 第一轮条目 | 状态 | 说明（部分解决 / 未解决处写明还差什么） |
|---|---|---|
| 1. Server / worker / 队长目录重名碰撞 | **部分解决** | 13.2 已拆分为 `$CREW_HOME/tasks/`、`~/.crew/work/`、`~/.crew/lead/`、`~/.crew/wout/` 并加 `writeTextSafe`。还差：① 13.2 表的 `reports/<attemptId>.md` 与 13.9 的 `reports/<attemptId>-<seq>.md` 不一致；② `writeTextSafe` 逐级检查父目录属主和链接未限定从 `$HOME/.crew` 开始（见新问题 3）。 |
| 2. Worker 审批复用 `botId = 队长` 冲突 | **已解决** | 13.13 改为 `botId` / `worker` 二选一、按主体 key 隔离、附言直发 worker、复用 11.3 Codex 基线规则。 |
| 3. Worker outbox 链路（notify / 事件 / chat 头 / 命名空间 / 去重 / token 回收） | **已解决** | 13.2 / 13.8 / 13.11 / 13.14 / 13.15 已全部接通并隔离至 `~/.crew/wout/<attemptId>/`。 |
| 4. 计划修订 TOCTOU 与陈旧 `success` 结果 | **部分解决** | 13.3 / 13.4 已加 `baseRev`、节点指纹、上游重跑失效传递及批准时队列内二次复核。还差：提交时 `running` 的节点若在批准前变成 `failed`/`cancelled`，合并仍会静默重置重跑（见新问题 9）。 |
| 5. 历史计划卡片内容丢失 | **已解决** | 13.4 / 13.12 / 13.18 改为不可变 `PlanRevision` + `GET …/plans/:rev`，`Message.plan` 带摘要。 |
| 6. `worktree` 的 `base` 校验矛盾、规范化、复用与超时 | **部分解决** | 13.3 / 13.7 已补 `base: "@dep"`、`pwd -P`、120s 超时 + `prune`、三态建法。还差：13.7 按 `base` 字符串判断复用，会导致 `@dep`（或移动了的外部 ref）解析出新 `baseCommit` 时误复用旧 worktree（见新问题 5）。 |
| 7. 报告结算、`needs_input`、error 冲突、`launching` 取消、重启重复发 kickoff | **部分解决** | `AbortController`、`kickoff.state = sending`、重启先最终拉取、`error` 不进结算、消费旧报告与答复抢占均已补上。还差：13.9 结算规则、13.10 答复重试和 13.5 重试待停止态引入了新的实现缺陷（见新问题 1、6、7）。 |
| 8. 队长接入任务群与 `default` worker 沙箱 | **部分解决** | `wrapUserMessage`、`answerNeed`、`pendingDeliveries`、`sending` 恢复、Codex `--add-dir <repo>/.git`、Claude `Read(<work>/**)` 已补。还差：Claude `default` worker 未放行读同机上游 `out/` 与写自己的 `out/<attemptId>/`（见新问题 11）。 |
| 9. 同机 `bypass` 越权 & 转发/群回合诱导队长 | **已解决** | 13.1 明示同用户信任边界；13.11 拒绝转发回合和群回合里的任务命令，并校验 `sender === task.leadId`。 |
| 10. 报告注入队长、`base` 参数注入、符号链接写 | **已解决** | 13.11 全部 worker 文本进 `<crew-report>` + `encLine`、文件开头声明；13.3 `base` 白名单 + `--end-of-options`；13.2 `writeTextSafe`。 |
| 11. 手工重试不恢复 `skipped`、机器槽位饿死 | **已解决** | 13.5 第 1 步每次 `kick` 双向重算 `skipped`/`pending`；第 3 步全局槽位同步预留、确认停止后 FIFO 唤醒。 |
| 12. `TaskState` 状态机悬挂与非法转换 | **部分解决** | 13.6 已补完整状态转换表。还差：13.5 节点状态表漏 `pending → cancelled`；终态任务队长被删后发消息未定义；终态任务机器离线时「待停止 worker」在重启后会丢失（见新问题 6、11）。 |
| 13. 前后端 API 与 SSE 契约缺口 | **部分解决** | 已补 `task.removed`、重连同步、`{task, chat}`、`clientId`、`Attempt.live`/`runningSince`、`cleanup` 响应。还差：`GET /api/tasks` 精简结构会破坏断线合并、`GET …/report` 缺 `reportId`、无主 worker 界面缺 API、`retry`/`stop` 漏响应体（见新问题 2、11）。 |
| 14. `crew.sh` 参数矛盾与 `check_chat` | **已解决** | 13.15 已统一参数格式并放行 `task-[a-z2-7]{8}`。 |
| 15. `codex login status` 预检与并行非 worktree 警告 | **已解决** | 13.3 已补齐。 |
| 16. `roles/*.md` 相对路径与 artifacts 隔离 | **已解决** | 13.9 改写角色文件；13.2 改为每次尝试独立 `out/<attemptId>/`。 |
| 17. `crew whoami` 与 ⌘K 搜索适配 | **已解决** | 13.12 末尾已补齐。 |
| 18. `bypass` worker 的 `blocked` 审批与信任框防按错 | **部分解决** | 13.8 第 5、7 步已明确。还差：修订 `@dep` 节点若启动时才决定新建 `<nodeId>.2`，卡片上预列的目录可能与实际不完全一致（见新问题 5）。 |
| 19. 砍掉逐 worker 2 分钟 `hc get` 轮询 | **已解决** | 13.5 已砍掉。 |
| 20. 砍掉 5 项过度设计与 ibot 耦合 | **已解决** | 全部已砍掉并收敛为单一 `maxWorkersPerMachine`。 |
| 21. 真机冒烟污染 `$HOME` | **已解决** | 13.19 已加 `crew.inst`、备份恢复 `crew` 脚本并清理本次目录。 |
| 重点①–④（投递 / 免确认 / 信任框 / 跨机器） | **部分解决** | ②③④ 已落实；① 13.11 任务工作项按 `canLease` 准入但送达后不独占，仍会被紧随其后的普通 DM 插队打断（见新问题 4）。 |

---

## 二、第二稿新增与剩余问题（按严重程度排序）

### 阻塞

1. **[阻塞] 13.9** — 结算规则存在 3 处逻辑错误：按 `baselineTurn` 过滤报告、要求瞬时状态 `idle/done` 且无重启/null 出口、`reviewer/tester` 无条件强制 `VERDICT` —
   - 场景：① worker 在 `working` 期间（此时 `turn === baselineTurn`）执行 `crew report` 并被 notify 拉取，随后回合结束 `turn` 才加 1；② Claude 回合结束后瞬时状态常变为 `null`（10.5 已实测 `done → turn(done) → status null`），或 Server 宕机期间 worker 已结束、重启快照里 `turn > baselineTurn` 但 `status === null`，而 13.9 禁用了 60 秒安静兜底；③ `reviewer`/`tester` 因环境受阻或需拍板提交 `STATUS: needs_input` 或 `STATUS: failed`（未完成评审，无 `VERDICT`）。
   - 后果：① 按「`baselineTurn` 之后」过滤会丢弃 `working` 期间正常收下的报告，错误催报；② `status === null` 永远不满足「状态是 idle/done」，节点死等到 90 分钟超时；③ 强制要求 `reviewer`/`tester` 必须写 `VERDICT`，导致合法的 `needs_input`/`failed` 报告被判不可用。
   - 建议：① 用消费游标（如 `consumedReports = attempt.reports.length`，在 `needs_input` 消费后推进）区分新旧报告，绝不按 `turn > baselineTurn` 过滤；② 执行结束判定对齐 10.5：实时看 `turn > baselineTurn` 且 `turn` 事件自带 `state ∈ {idle, done}`，快照对账时 `turn > baselineTurn` 且 `status?.state ∉ {working, blocked, error}` 即触发结算；③ 仅当 `reviewer`/`tester` 且 `STATUS ∈ {success, partial}` 时强制要求有且只有一个合法 `VERDICT`；另补明催报 `terminal.send` 遇 `finished`/`not_found` 直接失败、遇 `blocked`/`unavailable` 延迟重试而不提前置 `nudged`。

2. **[阻塞] 13.12 / 13.18** — `GET /api/tasks` 返回「不含尝试明细」的 `Task[]`，SSE 断线重连按 `ver` 合并会清空正在查看的完整任务 —
   - 场景：前端正打开任务详情（经 `GET /api/tasks/:id` 或 `task.upsert` 拿到含 `attempts` 的完整 `Task`，`ver = 10`）；SSE 断线重连后按 8.3/13.12 拉 `GET /api/tasks` 拿到 `ver = 11` 的精简对象，按 `ver` 大的赢合并。
   - 后果：打开中的节点面板丢失全部 `attempts`、用时、报告列表和实时状态，且精简响应与 13.18 定义的 `Task`（`attempts: Attempt[]` 必填）冲突。
   - 建议：P3a 任务最多 30 节点且 `TaskNode` 已不含 20KB `task` 正文，直接让 `GET /api/tasks` 返回完整 `Task[]`；若坚持拆精简列表，则单独定义 `TaskSummary` 类型不与 `Task` 按 `ver` 合并，并在 SSE 重连时对当前打开的任务另拉 `GET /api/tasks/:id`。

3. **[阻塞] 13.2** — `writeTextSafe` 要求「父目录逐级检查不是符号链接、属于当前用户」未限定起点，在 macOS / 常见 Linux 上必失败 —
   - 场景：macOS 上 `/Users` 属 `root`、`/tmp` 是指向 `/private/tmp` 的符号链接；部分 Linux 上 `/home` 也是符号链接且属 `root`。若从 `/` 逐级向上查，每次写入都会拒绝。
   - 后果：所有写 brief、upstream、lead 文件的操作全部失败，任务无法启动。
   - 建议：明确只从 `$HOME/.crew` 开始向下逐级检查（`$HOME/.crew` 及各级子目录非符号链接且属当前用户），不查 `$HOME` 以上的系统目录；顺手把 13.2 表的 `reports/<attemptId>.md` 统一改成 13.9 的 `reports/<attemptId>-<seq>.md`。

4. **[阻塞] 13.11** — 任务工作项准入用 `canLease` 但送达后不独占，会被排在后面的普通 DM 立即插队打断 —
   - 场景：队长队列里有任务事件 `e1`（T=1s）和用户 DM `m1`（T=2s）。`e1` 送入终端并建 `occ`（`occ.chatId = taskId`）后不独占，`pump` 立刻检查 `m1`；而现有 DM `canDeliver`（`crew.ts:796`）不检查 `rt.occ` 和 `working`。
   - 后果：`e1` 送达 1 毫秒后 `m1` 就硬塞进正在处理任务的队长终端，污染上下文并覆盖 `occ.chatId`，导致任务审批卡片错归 DM。
   - 建议：调度器增加跨会话保护——当 `rt.occ` 存在且 `rt.occ.chatId !== next.chatId` 时，普通 DM 也须等 `rt.occ` 解除后再投（仅同 DM 连续消息可在 `working` 中继续投）；同时明确同任务事件合并仅合并**连续的**排队事件，不越过夹在中间的任务群用户消息。

5. **[阻塞] 13.7 / 13.4** — 修订重跑 `worktree` 节点仅按 `base` 字符串决定复用，会导致 `@dep` 重跑后误用基于旧提交的陈旧 worktree —
   - 场景：`impl-a`（worktree）→ `impl-b`（worktree，`base: "@impl-a"`）均成功后，修订同时 `rerun` 两者；`impl-a` 产出新提交 `C1'`，轮到 `impl-b` 启动。13.7 写「修订后重跑时，机器、仓库、`base` 都没变也复用」。
   - 后果：`impl-b` 的 `base` 字符串仍是 `"@impl-a"`，复用了基于旧提交 `C1` 的旧 worktree，完全看不到 `impl-a` 的新代码（外部移动 ref 如 `main` 同理）；此外若启动时才决定新建 `<nodeId>.2`，13.4 计划卡片上预列的自动信任目录会与实际目录对不上。
   - 建议：修订重跑复用判断改为比较**启动时解析出的 `baseCommit`** 与 `NodeRuntime.worktree.baseCommit`——同轮重试复用，修订重跑只要 `machine`/`repo`/`baseCommit` 任一变化即新建 `<nodeId>.<k>`；13.4 卡片对 worktree 节点声明自动信任范围时同步覆盖可能新建的 `wt/<nodeId>*`（或预分配新后缀 `<k>`）。

6. **[阻塞] 13.5 / 13.6 / 13.8 / 13.14** — 「待停止旧 worker」在自动重试中缺少状态隔离，且终态任务重启后会丢掉待停止 worker —
   - 场景：① 节点超时准备自动重试，但远端机器离线导致 `hc kill` 失败、进入 30 秒重试（13.8 第 8 步）；② 取消或 `fail`/`done` 任务时远端机器离线，任务已进入终态但旧 worker 仍待停止，随后 Server 重启（13.14 只加载「未结束的任务」）。
   - 后果：① 重试等待停止期间，节点若仍 `running` 会每 10 秒重复触发超时，若提前转 `pending` 会并发起新尝试踩坏 worktree，若转 `failed` 会误触发下游 `skipped`；② 重启后不加载终态任务，远端仍活着的 worker 既不占槽也不再重试 kill，直接漏成孤儿。
   - 建议：① 明确节点等待旧 worker 停止以重试时，保留 `running` 但由 `attempt.live.stopping = true` 屏蔽计时/超时/error 自动继续/结算和二次启动，确认停止后再转 `pending`；② 13.6 明确终态任务立即切状态，但未确认停止的 worker 仍记在全局 `workers.json`（`stopping: true`），13.14 启动时从 `workers.json` 重建所有 `stopping` 槽位与 30 秒 kill 重试，不依赖任务是否已结束。

---

### 重要

7. **[重要] 13.10** — `needs_input` 答复在终端已结束时会陷入 30 秒死循环，且重启未区分「待发」与「发送中」 —
   - 场景：① `terminal.send` 返回 `finished`/`not_found` 时，13.10 笼统归为「明确失败 → 保持 sending，30 秒后重试」；② 答复还在等 worker 空闲或退避重试（未调用 `terminal.send`）时 Server 重启，13.14 将 `sending` 一律变 `unknown` 按 `running` 处理。
   - 后果：① 终端已死仍无限重试；② 从未发出的答复重启后不再重发，worker 干等到超时。
   - 建议：拆分 `queued`（已抢占落盘、等待准入或临时错误退避，重启继续投）与 `sending`（正在 `terminal.send`，重启转 `unknown`）；`finished`/`not_found` 立即停止重试并触发 `needs_input` 终端结束处理；节点 `stop`/任务 `cancel` 时取消答复重试定时器。

8. **[重要] 13.3 / 13.11** — `guide.md` 指导队长把被 reject 的 `review` 放进 `rerun`，与 13.3 校验规则矛盾 —
   - 场景：13.11 指南写「让 review 依赖 fix 并放进 `rerun`」；但 `VERDICT: reject` 的 `review` 状态是 `failed`（13.5），13.3 规定 `rerun` 只接受 `success / partial` 节点（`failed` 节点在 13.4 中自动重置）。
   - 后果：队长按指南操作会触发 `plan_invalid` 被拒，平白多走一轮返工。
   - 建议：改 `guide.md` 说明「`failed` 节点修订时自动重置，不要写进 `rerun`；只有重跑 `success`/`partial` 节点才写 `rerun`」（或在校验里明确对 `failed` 节点写进 `rerun` 做幂等容忍，推荐前者）。

9. **[重要] 13.4** — 提交时 `running` 的节点在批准前转为 `failed`/`cancelled`，批准合并会静默重启它 —
   - 场景：修订提交时节点 A 正在 `running`（不在卡片 `diff.reset` 里）；批准前 A 失败（如 `reject`）或被用户手动 `stop` 为 `cancelled`。用户点批准后，13.4「`failed / skipped / cancelled` → `pending`」静默重置 A。
   - 后果：用户批准未涉及 A 的修订，却把刚被 reject 或刚手动停止的节点重新跑起来。
   - 建议：13.4 批准复核时，检查提交时处于 `launching`/`running`/`needs_input` 的节点若此刻已变 `failed`/`cancelled`，直接返回 `409 APPROVAL_STALE` 让队长基于最新状态重提。

10. **[重要] 13.8 / 13.14** — `terminal.run` 返回后、回写 `terminal` 前崩溃会破坏 13.8 第 8 步的停机核对 —
    - 场景：13.8 第 1 步写 `workers.json`（`terminal: null`），第 4 步 `terminal.run` 成功后、回写 `terminal` 前崩溃；重启后 13.14 按 `crew.worker = attemptId` 找回该终端，但 `workers.json` 里仍无终端地址，导致 13.8 第 8 步「终端地址对得上」校验失败。
    - 后果：重启找回的 worker 终端后续无法被自动停止回收。
    - 建议：13.14 按 `crew.worker = attemptId` + `crew.inst` 匹配到 `workers.json` 中 `terminal === null` 的记录时，立即回填 `terminal` 地址并落盘 `workers.json`。

11. **[重要] 13.8 / 13.12 / 13.14 / 13.18** — 4 处剩余契约与边界缺口 —
    - 场景：① 13.8 Claude `default` worker 仅放行 `Read(<work>/**)`（单节点目录），读同机上游 `work/<taskId>/<dep>/out/**` 和写自己的 `out/<attemptId>/**` 仍弹审批；② 13.12 `GET …/report?attempt=` 无 `reportId` 参数，前端无法读取同一尝试里多份报告中的早期报告（如 `needs_input` 报告）；③ 13.14 写「用户可以在界面上手动结束（列在『无主 worker』里）」，但 13.12 / 13.17 / 13.18 没有任何模型、API 或 SSE 定义，且 `POST …/retry`、`stop` 漏写返回 `200 Task`；④ 13.5 节点状态表取消任务漏了 `pending → cancelled`，13.6 允许终态任务群继续发言却未定义队长被删后的行为。
    - 后果：前后端联调在多报告查看、无主 worker 界面、终态发言和 Claude `default` 沙箱上会返工。
    - 建议：① Claude `default` 追加 `Read(<h>/.crew/work/<taskId>/*/out/**)` 和 `Write(<work>/out/<attemptId>/**)`；② `GET …/report` 支持 `?attempt=<id>&reportId=<id>`（默认最新）；③ 明确 `retry`/`stop` 返回 `200 Task`，并将「无主 worker」在 P3a 砍成只发 notice（用户手动 `hc kill`）或补齐接口契约；④ 13.5 补 `pending → cancelled`，13.6 补「队长已删时向终态任务群发消息返回 `409`」。

12. **[重要] 13.11** — 被拒命令去重、`done` 总结落盘与报告文件写入顺序未钉死 —
    - 场景：① `plan_invalid` 等被拒命令没有 `task.json` 效果记录，若删 outbox 文件前崩溃会重复刷报错事件；② 报告正文落盘与 `task.json` 更新、`done` 任务群总结消息写入与 `task.json` 更新的先后未明确，中间崩溃会导致 `task.json` 指向不存在的报告文件或任务已 `done` 却缺总结消息。
    - 后果：异常崩溃后出现报错刷屏、报告 404 或任务群缺失交付结论。
    - 建议：明确顺序——报告正文先落盘 fsync 再写 `task.json`；被拒命令先写 `receipts.jsonl`（`result: 'rejected'`）再删文件；`done` 总结消息以 `(leadId, botMsgId)` 幂等写入 `ChatStore`（或在启动时按 `task.summary` 补齐）再写 `receipts.jsonl`。

---

## 结论

**改完再开工**

## 第二轮处理（第三稿）

第二轮 codex 15 条、agy 12 条全部接受，改法见 design.md 第 13 节开头「第三稿」说明。

## 第三稿：codex

以下 C1–C15、A1–A12 均指**第二轮** codex、agy 的编号。“已解决”指规格闭环，不代表实现完成。本次仅执行只读检查，未修改文件或运行改变系统状态的命令。

| 第二轮问题 | 第三稿核对 | 依据／仍缺内容 |
|---|---|---|
| C1：执行中下游的失效 | 已解决 | 13.3 求传递闭包，包含执行中节点就拒绝；批准时重算。 |
| C2；A5：按提交复用 worktree | 已解决 | 13.7 区分自动重试与重置后启动，后者比较解析出的 `baseCommit`。 |
| C3；A6：停止隔离、终态回收、重试门禁 | **部分解决** | `retrying` 和全局回收登记已补；双文件崩溃恢复、修订重置及清理入口仍缺门禁，见下文 1、2。 |
| C4：队长答复的问题身份 | 已解决 | CLI、API 均必带并严格匹配 `questionId`，问题绑定 attempt。 |
| C5；A7：答复 unknown、queued 恢复 | 已解决 | 13.10 发送前保存基线、游标和催报状态；queued 重投，sending→unknown，结束终端不再重试。 |
| C6；A1：报告归属及结算 | 已解决 | 报告游标与 turn 基线分离；推进游标前屏障；补齐 null 快照出口及条件 VERDICT。此结论遵循 brief 禁止后台工作的约束。 |
| C7；A12：唯一提交点、去重、副作用 | **部分解决** | 正常提交顺序、正文先落盘、幂等副作用均已补；终态任务的 effects 恢复仍可能遗漏，见下文 3。 |
| C8：kick 守卫、needs_input 不回收 | 已解决 | 13.5 明确仅 running 任务调度，needs_input 保留 worker、token、槽位。 |
| C9；A3：安全写入 | **部分解决** | 检查起点和相对操作已补；`mv` 的目标目录语义及 cwd 重叠仍破坏防护，见下文 5。 |
| C10；A5 的信任范围 | 已解决 | 明确授权任务 worktree 根下目录，覆盖后缀变化；批准后冻结，自动接受只认快照。 |
| C11：事件顺序、命令生成来源 | 已解决 | 只合并连续事件；CLI 按生成时的回合标记写 `ctx`，Server 拒绝该来源。 |
| C12：不可变计划与审批元数据 | 已解决 | `PlanContent`、`PlanMeta` 分离，后者随 Task 更新。 |
| C13：跨机器真实输入依赖 | **部分解决** | implementer／integrator／worktree→代码消费者已有硬限制；仍按角色推断输入。例如 designer 生成必须实际执行的文件供异机 tester 使用，仍可通过。需要明确依赖输入类型，跨机只接受 report。 |
| C14：资产清理、冒烟脚本 | 已解决 | worktree 独立资产登记；冒烟明确要求 CLI v4 向后兼容 v3，结束恢复。清理与未回收 worker 的新冲突见下文 2。 |
| C15：内部／公开契约 | **部分解决** | 恢复字段已分内部列出；跨会话占用的持久化来源仍缺，见下文 4。 |
| A2：列表／详情合并 | 已解决 | GET 列表、详情和 SSE 统一完整 Task。 |
| A4：普通 DM 插入任务执行 | **部分解决** | 正常运行已有跨会话保护；重启后无法可靠恢复占用所属会话，见下文 4。 |
| A8：reject 后的 rerun 指南 | 已解决 | failed 自动重置，不要求写 rerun；误写也容忍。 |
| A9：提交后失败／停止被静默重启 | 已解决 | 13.4 增加批准过期检查。 |
| A10：终端地址回填 | 已解决 | 按实例、attempt 标签找回后回填 `workers.json`。 |
| A11：权限、多报告、API、终态边界 | 已解决 | 所列四组缺口均已补齐或明确裁剪。 |

以下按严重程度列出第三稿仍会导致错误行为的缺口；上表已经说明的跨机输入限制不再重复展开。

1. **[阻塞] `task.json` 与回收登记之间缺少恢复对账。**

   **位置：** [13.5](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1561)、[13.8](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1609)、[13.14](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1811)。

   **场景：** 节点已持久化为 retrying，尚未把全局登记改成 stopping 就崩溃；或者全局已 stopped，尚未把 retrying 改回 pending 就崩溃。另有“先登记 worker、再写 Attempt”之间崩溃的窗口。

   **后果：** 第一种重启按 active 接回，却不会重新发起回收；第二种既没有未回收 worker，也没有触发 pending 的回调，节点永久停在 retrying；第三种留下没有业务 Attempt 的登记和槽位。

   **建议：** 明确启动对账矩阵：retrying／终态节点对应的未回收执行必须继续回收；retrying 的旧执行已 stopped 则补 pending；登记存在但 Attempt 未提交的预留必须恢复撤销。所有补偿幂等，不能只按 `workers.reclaim` 单边恢复。

2. **[阻塞] 修订重置和任务清理可以绕过“旧执行已停止”门禁。**

   **位置：** [13.4 合并](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1526)、[13.12 清理／删除](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1797)。

   **场景：** A 已 failed／cancelled，但旧 worker 仍 stopping。修订直接把 A 重置为 pending；任务并发大于 1 时，旧执行占着一个槽仍不妨碍新 A 启动。另一条路径是取消任务后立即 cleanup／DELETE，此时 worker 尚未停止。

   **后果：** 新旧尝试同时操作复用 worktree；清理还可能删除活 worker 的工作目录、尚待最终拉取的 outbox，或归档仍需更新的任务状态。

   **建议：** 把手动 retry 的回收门禁统一应用到修订批准：将重置的节点存在未停止旧执行时拒绝批准。cleanup／DELETE 必须等该任务全部执行 stopped、最终拉取及待提交操作完成后再执行。

3. **[阻塞] 终态任务的未完成 effects 没有可靠加载入口。**

   **位置：** [13.11 提交顺序](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1775)、[13.14 启动加载](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1811)。

   **场景：** `done` 已把任务终态、summary、总结消息 effect 原子写入 task.json，随后在执行 effect 前崩溃。worker 此时都已 stopped。13.14 只加载未结束任务和未回收 worker，找不到该终态任务的 effects。

   **后果：** 任务显示 done，但总结消息、相关通知永久缺失；“启动时补做 effects”的承诺无法落实。

   **建议：** 启动时扫描所有未归档 task.json 的 effects，或维护可恢复的全局待办索引；终态不能排除在补偿加载范围外。归档也应等待 effects 清空。

4. **[重要] 跨会话保护没有持久化占用所属会话。**

   **位置：** [13.11 跨会话保护](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1737)、[13.18 内部字段](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1936)。

   **场景：** 任务事件已送达，队长仍 working，Server 重启。现有 `StoredBot.lastSend` 只保存终端与 baseline，恢复代码也据此重建占用；第三稿没有要求持久化占用的 `chatId`。

   **后果：** 无法判断恢复中的执行来自任务群还是 DM。排队 DM 可能突破跨会话保护，审批也无法可靠归属任务群。公开 Task DTO 再完整也不能恢复这项事实。

   **建议：** 给 bot 内部发送记录增加 `chatId`／工作项来源，发送前持久化，恢复占用时带回；未知来源应等待占用结束。该字段留在 Server 内部，明确不进入公开 DTO。

5. **[重要] 相对 `mv` 仍可能跟随“指向目录的链接”，cwd 限制也没有保证控制目录不可写。**

   **位置：** [13.2 writeTextSafe](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1455)。

   **场景：** `./<name>` 是目录或指向目录的符号链接。`mv -f <tmp> ./<name>` 会把临时文件移进目标目录，不能保证“只替换链接本身”。同时，当前 cwd 规则只排除 HOME 和包含 `.crew` 的祖先，仍允许 cwd 位于 `.crew/work/<taskId>` 等内部目录，使 default worker 的可写根覆盖 `in/`。

   **后果：** Server 报写入成功，预期文件却未更新；目标为目录链接时还可能写到目录外。仅靠“不把 in 加入 add-dir”也不能保证 in 不可写。

   **建议：** 使用目录句柄相对的原子 rename／replace，确保替换目标目录项、遇真实目录报错；限制 `name` 为单一文件名。另明确禁止 worker 可写根与 Server 控制目录重叠，包括 cwd 位于 Crew 运行目录内部的情形。

改完再开工。
## 第三稿：agy


---

## 一、第二轮问题核对表（codex 1–15 / agy 1–12）

以 C 表示第二轮 codex 编号，A 表示第二轮 agy 编号。

| 第二轮条目 | 状态 | 说明（部分解决处写明还差什么） |
|---|---|---|
| C1：上游重跑使执行中下游失效 | **部分解决** | 13.3 已加失效闭包并拒绝闭包内 `launching/running/needs_input/retrying`；但第 1499 行与 13.4 的「正在执行不能改/删」漏了 `retrying`（见新问题 4）。 |
| C2 / A5：`@dep` 复用基于旧提交的 worktree | **已解决** | 13.7 改为启动时按解析出的 `baseCommit` 比较，变了新建 `<nodeId>.<k>`。 |
| C3 / A6：停止确认、终态回收、`retrying` 与在途启动 | **部分解决** | 13.5 / 13.8 / 13.14 已独立 `workers.json` 的 `reclaim` 生命周期、新增 `retrying`、重启加载终态任务的非 `stopped` 尝试、读屏失败不阻断 kill。还差：`stopping` 期间 13.9 仍接收报告、`wout` 清理失败卡槽位、`terminal.run` 未调用/结果未知的回收分支、批准修订遇 `stopping` 误作废卡片（见新问题 2、4）。 |
| C4：队长答复缺 `questionId` | **部分解决** | 13.10 / 13.15 已改为 `crew answer <taskId> <nodeId> <questionId> <文本|->` 并严格匹配；仅 13.11 第 1772 行 `type: answer` 漏列 `question:` 头（见新问题 5）。 |
| C5 / A7：答复 `unknown` 沿用旧基线、`queued`/`sending` 区分、`finished` 死循环 | **已解决** | 13.10 拆出 `queued`/`sending`，发送前拉取屏障并落盘 `{baselineTurn, reportCursor, nudged: false}`，`sent`/`unknown` 共用快照，`finished`/`not_found` 走终端结束。 |
| C6 / A1：报告游标归属、结算 `status: null`/重启、reviewer `needs_input` `VERDICT`、催报错误 | **已解决** | 13.9 全部补齐。 |
| C7 / A12：任务命令唯一提交点、副作用补齐、被拒命令去重、`workers.json` 串行写 | **部分解决** | 13.2 / 13.11 已定 `task.json` 为唯一提交点 + `effects[]` + 被拒命令写 `receipts.jsonl` + `workers.json` 单独串行写。还差：终态任务未做完的 `effects[]` 重启会被跳过；`ChatStore` 现有去重不承接任意副作用幂等 key（见新问题 3）。 |
| C8 / A11④：`kick` 状态守卫、`needs_input` 不回收、`pending → cancelled`、终态队长被删 | **已解决** | 13.5 / 13.6 已全部补齐。 |
| C9 / A3：`writeTextSafe` 相对操作、父目录起点、禁止 `cwd` 盖住 `.crew`、报告文件名统一 | **部分解决** | 13.2 已改为从 `$HOME/.crew` 开始检查并在目录内相对操作、统一 `reports/<reportId>.md`。还差：`mv -f` 遇指向目录的符号链接会移入目录、`$HOME` 含符号链接时 `pwd -P` 比较误败、`HerdrClient.exec` 缺 stdin 触发 Linux `ARG_MAX`、以及未禁止 `cwd` 落在 `$HOME/.crew` 内部（见新问题 1）。 |
| C10：冻结信任目录 | **已解决** | 13.4 / 13.8 / 13.18 已冻结 `cwd` 与任务 `wt/` 根进 `PlanMeta.approved.trustDirs`。 |
| C11 / A4：跨会话保护、只合并连续事件、`ctx:` 回合头 | **部分解决** | 13.11 / 13.15 已补跨会话保护、连续事件合并和 `ctx: room|relay`。还差：投递任务工作项前需先调 `clearStaleMarker` 清掉重启残留的回合标记（见新问题 5）。 |
| C12：`PlanRevision` 不可变缓存冲突 | **已解决** | 13.12 / 13.18 已拆为不可变 `PlanContent` + 可变 `PlanMeta`。 |
| C13：跨机器代码依赖直接拒绝 | **已解决** | 13.3 已明确上游写代码而下游读/改代码必须同机。 |
| C14：worktree 资产登记与冒烟脚本兼容 | **已解决** | 13.7 已建 `worktrees[]` 资产表；13.19 明确 CLI v4 向后兼容 v3。 |
| C15 / A2, A11①–③：`GET /api/tasks` 完整返回、内部/公开字段、`reportId`、Claude `default` 放行、`retry`/`stop` 返回体、砍无主 worker 界面 | **已解决** | 13.8 / 13.12 / 13.14 / 13.18 已全部补齐。 |
| A8：`guide.md` 与 `rerun` 校验冲突 | **已解决** | 13.3 / 13.11 已统一：`failed` 自动重置，不写进 `rerun`（写了也容错）。 |
| A9：批准复核拦截提交前 `running` 已变 `failed`/`cancelled` | **已解决** | 13.4 第 1522 行已补齐。 |
| A10：`workers.json.terminal` 为 null 重启回填 | **已解决** | 13.8 第 8 步、13.14 已补齐。 |

---

## 二、第三稿新增与剩余问题（按严重程度排序）

### 阻塞

1. **[阻塞] 13.2** — `writeTextSafe` 存在 3 处实操缺陷（目标是指向目录的符号链接、`$HOME` 含符号链接、Linux `ARG_MAX`），且 `cwd` 校验漏了落在 `$HOME/.crew` 内部 —
   - 场景：① 13.2 写 `mv -f -- <tmp> ./<name>（目标是链接也只替换链接本身）`，但在 macOS 和 Linux 上，若 `./<name>` 是**指向已存在目录的符号链接**，`mv -f tmp ./name` 会把 `tmp` 移进那个目录而非替换链接（macOS BSD `mv` 也没有 `-T`）；② 若 `$HOME` 本身经过符号链接（如 macOS 冒烟/单测 `HOME=/tmp/...` → `/private/tmp/...`），`cd -P` 后的 `pwd -P` 与未规范化的 `$HOME/.crew/...` 比较必失败；③ 现有 `HerdrClient.exec`（`herdr/real.ts:259`）只传 `argv` 不传 `stdin`，若把最大 256KB 的报告正文放进 `argv`，在 Linux（agent103）超过单参数 128KB 上限（`MAX_ARG_STRLEN`）会直接 `E2BIG`；④ 13.2 拒绝了「`cwd` 包含 `$HOME/.crew`」，未拒绝「`cwd` 落在 `$HOME/.crew` 内部」。
   - 后果：符号链接指向目录时防护失效；`$HOME` 含链接时全部写文件报错；向远程 Linux 写大报告崩溃；worker 仍可把 `cwd` 设到 `$HOME/.crew/work` 等内部目录。
   - 建议：① 在 `mv -f` 前明确 `[ -L "./$name" ] && rm -f -- "./$name"` 且 `[ -d "./$name" ]` 直接报错退出；② `MachineOps.home()` 返回 `(cd -P -- "$HOME" && pwd -P)` 物理路径作为基准；③ `HerdrClient.exec` 补上 `hc` `machine.exec` 原生支持的 `input`（base64 stdin），`writeTextSafe` 从 stdin 写临时文件；④ 计划校验拒绝 `cwd` 与 `$HOME/.crew` 相等或互为父子目录。

2. **[阻塞] 13.8 第 8 步 / 13.9** — `stopping` 回收流程与报告入库、槽位释放及 `terminal.run` 异常分支存在耦合错误 —
   - 场景：① 节点超时进 `retrying`、被用户 `stop` 成 `cancelled`、或任务取消后，13.8 第 8 步把 `reclaim` 置为 `stopping` 并在 `kill + rm` 后调 `flushOutbox`；但 13.9 规定「发送者必须是 `workers.json` 里 `reclaim` 不是 `stopped` 的 attempt」，`stopping` 仍满足该条件；② `kill + rm` 确认终端已死后，若机器瞬间断线导致后面的 `flushOutbox` 或删除 `~/.crew/wout/<attemptId>` 失败，按第 8 步顺序会停在 `stopping` 不释放机器槽位；③ `launching` 在调用 `terminal.run` 之前失败/中止（如 `brief > 20000`），或 `terminal.run` 返回 RPC 超时/断线（结果未知、未重启 Server），`terminal` 均为 `null`，第 8 步「地址为 null 等它返回，重启过才按标签查」覆盖不到这两种情况。
   - 后果：① 已取消/已结算/终态尝试仍会把迟到报告写进 `task.json`；② 终端确认死亡却因目录清理失败长期锁死并发槽；③ `terminal.run` 未调用会死等，RPC 超时结果未知会漏杀远端已起出的终端。
   - 建议：① 报告入库仅接受 `reclaim === 'active'` 且尝试未结算的报告；只在 `active` 尝试发现终端已死（13.5 / 13.14）时于结算前做 `flushOutbox`，进入 `stopping` 后不再把报告入库；② 确认终端已死并作废 token 后立即转 `stopped` 释放槽位，`~/.crew/wout/<attemptId>` 删除失败转后台清理不占槽；③ 区分 `terminal.run`「未调用 / 明确失败」（直接 `stopped` 释槽）与「结果未知」（30 秒重试时同样按 `hc.list({ 'crew.worker': attemptId })` 查杀，不依赖 Server 重启）。

3. **[阻塞] 13.11 / 13.14** — 终态任务的未完成 `effects[]` 重启后会漏补做，且现有 `ChatStore` 不支持通用副作用幂等 key —
   - 场景：① 队长发 `crew task done` / `crew task fail`：先将 `task.json` 原子写为 `state = 'done'` + `effects = [总结消息]`，随后在执行第 3 步前 Server 崩溃；重启后 13.14 只「加载未结束的任务」，不会加载这个已 `done` 的任务；② 13.11 要求 `ChatStore` 按 `<taskId>:<sender>:<botMsgId>:<kind>` 去重，但现有 `ChatStore`（`store/chats.ts:151-152`）仅索引用户 `clientId` 和严格匹配 `BotMsgId` 正则的 `byBotMsgId`，`appendNotice` 无去重且同命令多条副作用不能共用 `botMsgId`。
   - 后果：① `done`/`fail` 落盘后崩溃会导致任务群永久缺失交付总结消息；② 按现有 `ChatStore` 直接实现会校验失败或重复发副作用消息。
   - 建议：① 13.14 启动时扫描所有任务（含终态）或维护未完成副作用索引，凡 `effects.length > 0` 一律补做并清空；② 明确在 `ChatStore` / `Message` 增加通用 `effectKey` 去重索引，覆盖 `notice` / `plan` / `bot` 全部副作用。

---

### 重要

4. **[重要] 13.3 / 13.4** — `retrying` 漏出 13.3 不可修改/删除规则，且批准修订遇 `stopping` 旧尝试会误把计划卡片标 `superseded` —
   - 场景：① 13.3 失效闭包（第 1503 行）列了 `retrying`，但第 1499 行「定义不能改、不能删」与 13.4（第 1522、1529 行）只列了 `launching / running / needs_input`；② 某 `failed`/`cancelled` 节点的旧 worker 尚在短暂 `stopping` 中，用户批准修订触及 13.5 第 1563 行门禁（须旧尝试全 `stopped`），按 13.4 第 1522 行处理会直接把合法计划卡片标 `superseded` 逼队长重提。
   - 后果：① 修订可能删改正在等旧 worker 停下的 `retrying` 节点导致回调状态错乱；② 旧 worker 短暂未停完导致用户刚批准的合法计划被作废。
   - 建议：① 13.3 / 13.4 中所有「正在执行」集合统一为 `launching | running | needs_input | retrying`；② 批准修订时若待重置节点仅因旧尝试仍在 `stopping` 受阻，返回 `409 BOT_BUSY`（不将计划卡片标 `superseded`），等停下后用户可直接再点批准（或合并时将该节点置 `retrying` 自动接续）。

5. **[重要] 13.11** — 投递任务工作项前未清重启残留的回合标记（`clearStaleMarker`），且 `type: answer` 漏列 `question:` 头 —
   - 场景：① 13.11 规定 `crew.sh` 见到 `~/.crew/turn/<bot>` 存在就给 `plan`/`answer`/`task` 加 `ctx: room|relay` 头并被 Server 拒绝；但现有 `crew.ts:837` 只在投递普通 DM 前调 `clearStaleMarker(id)`。队长若在群/转发回合中途重启（`adopt()` 置 `markerDirty = true`），重启后第一条投给它的是任务事件，未清残留标记会让它发出的合法 `crew plan`/`answer`/`done` 全部带旧 `ctx:` 头被拒；② 13.11 第 1772 行 `type: answer` 只写了头 `node:`，漏了 13.10 必填的 `question:` 头。
   - 后果：队长重启后首个任务回合里的全部任务命令被误拒；CLI 与 `outbox.ts` 头部协议遗漏字段。
   - 建议：调度器在投递**任务工作项**（任务事件、任务群用户消息）前同样执行 `clearStaleMarker(leadId)`；13.11 补全 `type: answer` 的 `node:`、`question:` 头及 `outbox.ts` 新增头部白名单（`ctx`、`node`、`question`）。

---

## 结论

**改完再开工**（第三稿整体骨架已非常扎实，上述 5 处均为局部定点修补、无需重构，补齐后即可开工）。

## 第三轮处理（第四稿）

| 问题 | 处理 |
|---|---|
| codex 1 两个文件之间的恢复对账 | 13.14 加对账矩阵（登记无 Attempt、active 但节点已结束、stopped 但节点 retrying、Attempt 无登记） |
| codex 2 / agy 4 修订重置、清理绕过回收门禁；执行中集合漏 retrying | 「执行中」统一为四种；要重置但旧尝试未停完 → 置 retrying 自动接续（不作废卡片）；cleanup / DELETE 要求全部 stopped 且 effects 清空 |
| codex 3 / agy 3 终态任务 effects 漏补；ChatStore 无通用幂等 | 启动扫描所有未归档 task.json；Message 内部字段 effectKey 建索引 |
| codex 4 跨会话保护的占用来源未持久化 | `StoredBot.lastSend.chatId`，来源不明按另一会话等待 |
| codex 5 / agy 1 writeTextSafe：目录链接、物理 HOME、ARG_MAX、cwd 在 .crew 内 | name 单文件名；真目录报错、链接先删；home 取物理路径；正文走 stdin；cwd 与 .crew 互为祖先后代都拒绝 |
| agy 2 stopping 期间仍收报告、wout 清理卡槽、terminal.run 未调用 / 结果未知 | 报告只收 active 且未结算；回收不再拉取，wout 后台清理；run 未调用 → 直接 stopped，结果未知 → 按标签轮询查杀，10 分钟查不到则 stopped |
| agy 5 任务工作项前清残留标记；answer 头 | 投递任务工作项前 clearStaleMarker；answer 头 node / question，outbox 白名单 |
| codex 核对表 C13 跨机器按角色推断 | 改成显式 `reportOnlyDeps`，跨机器依赖必须列在里面 |

## 第四稿：codex

| 第三轮问题 | 第四稿核对 | 依据／仍缺内容 |
|---|---|---|
| codex 1：双文件恢复对账 | 已解决 | 13.14 补齐孤立登记、终态回收、`retrying → pending`、Attempt 无登记的对账分支。 |
| codex 2：修订重置、清理绕过回收门禁 | 已解决 | 13.4 重置遇旧尝试未停止转 `retrying`；13.12 清理／删除要求全部 `stopped` 且 effects 清空。 |
| codex 3：终态任务 effects 漏恢复 | 已解决 | 13.11、13.14 明确扫描所有未归档任务，包括终态任务。 |
| codex 4：跨会话占用来源未持久化 | 已解决 | 13.11 增加 `StoredBot.lastSend.chatId`，未知来源保守等待。 |
| codex 5：安全写入与 cwd 重叠 | 已解决 | 13.2 补单文件名、目录／链接处理、物理 HOME，以及双向目录重叠检查。 |
| agy 1：安全写入四项缺陷 | 已解决 | 同上；正文明确经 stdin 传输，避免 argv 长度限制。 |
| agy 2：报告准入、回收卡槽、run 异常分支 | **部分解决** | 报告仅收 active 且未结算尝试；后台清理不占槽；run 分支已拆开。但未知结果仅凭十分钟查无终端就释放槽位，仍缺启动请求已结束的保证，见阻塞问题。 |
| agy 3：effects 恢复及通用幂等 | 已解决 | 全量扫描未归档任务；增加内部 `Message.effectKey` 和 ChatStore 去重索引。 |
| agy 4：执行中漏 retrying、合法修订被作废 | 已解决 | 执行中统一四种状态；旧 worker 尚在回收时不作废卡片，转 `retrying` 接续。 |
| agy 5：残留回合标记、answer 头 | 已解决 | 13.11 明确投递任务工作项前清标记；补 `node`／`question` 及头白名单。 |
| codex 核对表 C13：跨机器仍按角色推断输入 | 已解决 | 13.3 改为显式 `reportOnlyDeps`，跨机器依赖必须声明只用报告。 |

阻塞问题：1 项。

- **位置：** [13.8 第 8 步，第 1652–1653 行](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1652)。
- **场景：** `terminal.run` 超时或断线，远端请求仍未完成；机器在线，连续十分钟列表里没有终端，规格便将尝试置 `stopped`。随后原请求才完成创建。现有 [RPC 超时处理](/Users/zhengxiwan/ide-workspace/icrew/packages/server/src/herdr/real.ts:103) 只结束本地等待，没有取消远端请求。
- **后果：** 槽位已释放，新尝试可启动，但旧终端仍可能迟到出现；旧尝试已停止轮询，造成执行泄漏、并发上限失效，清理也可能与迟到启动相撞。
- **建议：** 十分钟只能触发告警，不能作为 `stopped` 的依据。须确认原启动请求已完成／取消且终端不存在，或引入远端启动屏障，保证该 attempt 此后不能再创建终端，才能释放槽位。

改完再开工。
## 第四稿：agy


---

## 一、第三轮问题核对表（codex 1–5 + C13 / agy 1–5）

以 C 表示第三轮 codex 编号，A 表示第三轮 agy 编号。

| 第三轮条目 | 状态 | 说明 |
|---|---|---|
| C1：`task.json` 与 `workers.json` 双文件恢复对账 | **已解决** | 13.14 已补全 5 项幂等对账矩阵，13.18 为 `workers.json` 补齐 `runResult` 状态。 |
| C2 / A4：修订重置与清理/删除绕过回收门禁；执行中集合漏 `retrying` | **已解决** | 13.3 统一「执行中」为四种含 `retrying`；13.4 待重置节点有未停完旧尝试时置 `retrying` 自动接续（不作废卡片）；13.12 `cleanup`/`DELETE` 均门禁「全部 `stopped` 且 `effects[]` 清空」。 |
| C3 / A3：终态任务 `effects[]` 漏补做、`ChatStore` 缺通用幂等 key | **已解决** | 13.11 / 13.14 明确启动扫描所有未归档 `task.json`（含终态）补做 `effects[]`，`Message` 增加内部索引字段 `effectKey`。 |
| C4：跨会话保护未持久化占用所属会话 | **已解决** | 13.11 / 13.18 已为 `StoredBot.lastSend` 增加内部字段 `chatId`，未知来源按另一会话等待。 |
| C5 / A1：`writeTextSafe` 目录链接、物理 `$HOME`、Linux `ARG_MAX`、`cwd` 与 `.crew` 重叠 | **已解决** | 13.2 已明确 `name` 单文件名校验、物理路径 `$HOME`、正文走 `machine.exec` stdin、真目录报错/链接先删、以及按物理路径拒绝 `cwd` 与 `$HOME/.crew` 相等或互为祖先后代。 |
| A2：`stopping` 期间仍收报告、`wout` 清理卡槽、`terminal.run` 未调用/结果未知 | **已解决** | 13.8 / 13.9 已限定报告只收 `reclaim = active` 且未结算的尝试；回收不再拉取、确认终端死亡即释槽、`wout` 后台清理；补齐 `runResult` 各分支回收与 10 分钟兜底。 |
| A5：任务工作项前清残留回合标记、`type: answer` 缺 `question:` 头 | **已解决** | 13.11 已明确投递任务工作项前执行 `clearStaleMarker`，补齐 `answer` 的 `node:`/`question:` 头与 `outbox.ts` 白名单。 |
| C 核对表 C13：跨机器依赖按角色推断 | **已解决** | 13.3 / 13.18 已改为显式声明 `reportOnlyDeps`，跨机器依赖必须显式列入，且与 `base: "@dep"` 互斥。 |

---

## 二、第四稿新增阻塞问题

无

---

## 结论

**可以开工**

## 第四轮处理（定稿）

- codex 唯一阻塞（`terminal.run` 结果未知、10 分钟查不到就释放槽位，迟到的终端会泄漏）：接受。改为查不到不释放，前 10 分钟每 30 秒、之后每 5 分钟一直查；10 分钟发 notice；用户确认后用 `POST …/attempts/:attemptId/forget` 手动放弃（token 已作废，迟到的终端交不了报告，按无主 worker 告警）。
- agy：无阻塞，可以开工。
- 改动是局部的、方向是更保守（不自动释放），不再开第五轮，规格定稿。
