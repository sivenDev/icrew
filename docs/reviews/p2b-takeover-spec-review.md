# P2b 第二批规格评审（第 12 节：接管已运行的 Agent）

## 第一稿：agy

# Crew `docs/design.md` 第 12 节（P2b 第二批：接管已运行的 Agent）规格评审

> 评审范围：`docs/design.md` 第 12 节（第一稿），结合 `CLAUDE.md`、`docs/design.md` 4.1/4.2/8.5/10.5/11.2–11.4、`packages/server/src/core/{crew,prompts,approvals,rooms,outbox}.ts`、`packages/server/src/herdr/{types,real,fake,machine-ops}.ts`、`packages/server/src/{config,store/bots,store/relays,http/app}.ts`、`packages/shared/src/{models,api}.ts`、`packages/cli/crew.sh` 以及本机 `hc schema`（0.1.23）。

---

## P0（阻塞开工：直接破坏不变式 1/2 或导致双 bot 抢占同一终端）

### 1. 不变式 2 存在 3–60 秒 TOCTOU 窗口，而非「几毫秒」：用户正在打 `/exit` 时会把整段 `<crew-*>` 粘进 shell 执行

- **位置**：`docs/design.md` 12.2 第 2 条、12.6「发送前检查」（L1136–1138）、「终端前的人」（L1146）；`packages/server/src/herdr/real.ts` `send()`（L222–226）；`hc schema` `terminal.send`。
- **场景**：
  1. `hc schema` 中 `terminal.send` 的行为是：**如果用户在终端有未发送草稿，hc 最多等 60 秒直到用户回车或清空草稿，否则也要等约 3 秒安静期**（`real.ts` L223 也写明「hc 最多等对方的草稿 60 秒」；12.6 L1146「hc 没法知道输入框里有没有草稿」与 `hc` 实际行为相反）。
  2. Server 在 `terminal.send` 前调用 `terminal.get` 看到前台是 `claude`。
  3. 此时终端前的用户正在输入 `/exit`（或准备按 Ctrl-D / Agent 崩溃退出）。`terminal.send` 检测到草稿而等待；用户回车执行 `/exit`，Claude 退出、前台切回 `zsh`。
  4. `hc` 判定草稿已提交，随即把整段多行 `<crew-message>` / `<crew-turn>` / `<crew-relay>` 粘贴进 `zsh` 并回车。
- **后果**：
  - 严重破坏不变式 2。提示词里包含 `<`、`>` 重定向符、`$HOME/.crew/bin/crew ...` 命令，以及用户原文甚至**其他 bot 的不可信正文**（`<crew-relay>` / `<crew-turn>`），粘进 `zsh` 会直接覆盖 cwd 下文件或执行任意 shell 命令。
- **建议**：
  1. 规格必须正视 `terminal.send` 的 3–60 秒等待窗口，不能轻描淡写为「几毫秒」。
  2. 当 `terminal.get` 看到 `status.state === 'idle'` 时，对接管终端的 `terminal.send` 尽量传 `if: 'idle'`（让 hc 在**真正粘贴那一刻**复核状态：Agent 退出后 status 变成 `null`，hc 会直接报 `status_mismatch` 拒发，彻底堵住 idle 态的 3–60 秒窗口）；当 status 为 `done` / `null` 时（`if` 不支持 `done`/`null`），说明这是 hc 侧限制（长期最好推动 hc 给 `terminal.send` 增加 `foreground_pid` / `if_app` 守卫）。
  3. 同步修正 12.6 L1146 对 hc 草稿等待机制的描述。

---

### 2. 不变式 1 仅凭终端 `crew.takeover=1` 标签判断，在手动摘标签 / `hc.get` 异常 / 非原子打摘标签时会误杀用户终端

- **位置**：`docs/design.md` 12.2 第 1 条（L1074–1076）、12.5 步骤 1（L1126）、12.8（L1172–1184）；`packages/server/src/core/crew.ts` `stopBot`（L356）、`deleteBot`（L388）、`doStart`（L691–692、L743）、`reconcile`（L1658、L1671）、`killQuietly`（L1835–1838）。
- **场景**：
  1. **只传地址的调用点**：`stopBot`、`deleteBot`、握手失败（`doStart` catch）手里只有 `rt.terminal: string`，没有带标签的 `HcTerminal`。若 `disposeTerminal` 先调 `hc.get` 再看 `crew.takeover=1`，在 `hc.get` 临时超时/失败时必须 fail-safe（绝不 fallback 到 `kill`）。
  2. **标签被手动摘掉或只摘了部分**：用户执行 `hc label <t> crew.takeover=` 后再在界面点「放开」或「删除」，如果 `disposeTerminal` 按规格「判断看终端自己的标签，不看 bot 记录」，会直接对该终端执行 `hc.kill` + `hc.rm`。
  3. **摘标签顺序错误**：若 `disposeTerminal` 分多次调 `terminal.label` 且先摘了 `crew.takeover=` 再摘 `crew=`/`crew.bot=`，中间崩溃或断线后，`reconcile` 会看到只剩 `crew=1, crew.bot=<id>` 且 `wantRunning=false`（或已删除）的终端，直接 `kill + rm`。
  4. **离线删除后 `deletedBotIds` 丢弃了 `origin`**：机器离线时删除接管 bot，若期间该终端的 `crew.takeover` 标签被误删，重连后 `reconcile` 查 `deletedBotIds` 无法知道它曾是接管 bot。
- **后果**：用户的真实终端被 `hc.kill` / `hc.rm`，直接违背不变式 1。
- **建议**：
  1. `disposeTerminal` 采用**多条件并集（fail-safe）**：只要满足以下**任意一条**就绝不 `kill`/`rm`：
     - 终端带 `crew.takeover=1` 标签；
     - 对应 bot 记录（或已删除记录）的 `origin === 'takeover'`；
     - 无法 `hc.get` 确认终端标签（未知时绝不 kill）；
     - 额外兜底：对 Crew 自己新建的终端打 `crew.managed=1`（老终端兼容判断 `name === 'crew-' + id` 且非 takeover），只有确认是 Crew 自建终端才允许 kill/rm。
  2. `config.deletedBotIds` 保留 origin（或另存 `deletedTakeoverBotIds`），离线删除后重连对账仍具备双保险。
  3. 明确规定打标签与摘标签各用**单次原子 `terminal.label` RPC**；若分步摘除，必须先确认 `crew=` 和 `crew.bot=` 已摘除，最后才摘 `crew.takeover=`。

---

### 3. 并发接管同一终端无终端级互斥 + `botByTerminal()` 会命中已停止的旧 bot，导致双 bot 抢终端或新 bot 彻底收不到事件

- **位置**：`docs/design.md` 12.5（L1116–1131）、12.6（L1140）；`packages/server/src/core/crew.ts` `lifecycle`（L169）、`botByTerminal`（L1858–1861）、`markStopped`（L1818–1833）。
- **场景 A（并发竞态）**：
  1. 两个并发请求（双击、两台设备，或新建接管与换终端同时触发）都针对终端 `t8`：`POST /api/bots/takeover {terminal: "t8", id: "a"}` 与 `{terminal: "t8", id: "b"}`。
  2. 同步校验阶段都调 `hc.get("t8")`，此时后台步骤 1 尚未给 `t8` 打 `crew.bot` 标签，两者**同时通过校验**并返回 201。
  3. `lifecycle` 是按 `botId` 分桶的 `KeyedMutex`，`doTakeover("a")` 和 `doTakeover("b")` **并发执行**：互相覆盖 `crew.bot` 标签和 `~/.crew/term/t8` 绑定文件，并同时往 `t8` 发 `<crew-brief>`。
- **场景 B（顺序接管即必现的现有代码 bug）**：
  1. `bot-a` 接管过 `t8`，之后用户点「放开」（或 Agent 退出后重开）。按 12.6，`bot-a` 保留 `terminal: "t8"`，`rt.phase = 'stopped'`。
  2. 用户新建 `bot-b` 接管同一个 `t8`。此时 `this.rt` 中 `bot-a` 排在 `bot-b` 前面，且两者的 `rt.terminal` 都是 `"t8"`。
  3. `crew.ts` L1858：
     ```ts
     private botByTerminal(address: string): string | null {
       for (const [id, rt] of this.rt) if (rt.terminal === address) return id;
       return null;
     }
     ```
     `t8` 的所有 `status`/`turn`/`foreground`/`labels`/`finished` 事件全部路由给已停止的 `bot-a`（在 `onStatus` L1610 被直接丢弃），`bot-b` 永远收不到任何事件，接管握手必卡满 3 分钟超时失败。
- **后果**：同一终端被两个 bot 同时接管写乱，或正常「放开后再用另一个 bot 接管」100% 失败。
- **建议**：
  1. 增加内存中的**终端占坑表 / 终端级互斥**（如 `terminalOwners: Map<string, string>`，在同步校验通过后、返回 201/202 之前**同步登记**，或者直接在同步阶段完成 `terminal.label` 打标后再入队握手），确保同一终端在任一时刻最多只允许一个活跃/启动中的 bot 持有；释放/失败时在 `finally` 释放占坑。
  2. 修正 `botByTerminal(address)`：**只匹配 `rt.phase !== 'stopped'` 的活跃 bot**（或直接查 `terminalOwners`），并在另一个 bot 成功接管同一终端时，检查是否需要处理旧 bot 的引用。

---

### 4. 未记录和校验 `foreground.pid`：Agent 退出后用户重开新会话会被静默劫持，且会误用旧上下文

- **位置**：`docs/design.md` 12.1（L1061）、12.6（L1136–1140）、12.8「对账」（L1180–1181）。
- **场景**：
  1. Server 重启、事件流断开（`stream_down`/`missed`）或远程机器短时断线期间，用户在已接管终端 `t24` 里退出了原 `claude` 会话，然后 `cd /other/project` 启动了一个全新的 `claude` 进程（未收过 `<crew-brief>`，属于完全不同的任务）。
  2. 12.6 发送前检查和 12.8 对账都只校验 `basename(foreground.argv[0]) === bot.agent`，不校验 `foreground.pid`。
  3. `reconcile` 看到 `t24` 带 `crew.takeover=1`、`wantRunning=true`、`briefedTerminal === 't24'`、前台仍是 `claude` → 直接 `adopt()`（不重新握手！），随后把队列里的 DM、群回合、转发回合发给这个毫无关系的全新会话。
  4. 同样地，若用户退出 `claude` 后在 `t24` 里跑了一个非交互命令（如 `claude -p ...` 或 `claude doctor`），仅看 `basename(argv[0])` 也会误判为 Agent 仍在运行并往里发文字。
- **后果**：静默劫持用户新开的无关 Agent 会话（不同目录/项目、未建立 Crew 协议），消息错发且无任何提示。
- **建议**：
  1. 在 `StoredBot` 上持久化 `takeoverPid?: number | null`（接管握手时记录 `foreground.pid`，`release` / Agent 退出时清为 `null`）。
  2. 所有接管态判断（`foreground` 事件、发送前 `terminal.get`、`reconcile` 接回、审批按键前复核）均要求 `foreground?.pid === bot.takeoverPid` **且** `basename(argv[0])` 匹配。PID 变化一律按「原 Agent 已退出」放开处理。
  3. 同时考虑 `hc` 的 `keep: true` 终端重启（`restarted` 事件）：原地恢复的新进程 PID 必变，校验 PID 也能自动兜住。

---

## P1（高风险：并发漏洞、死锁、安全/可靠性缺陷、与现有机制冲突）

### 5. `doTakeover` 与 `stopBot` / `deleteBot` / `reconcile` 的并发与中止竞态会遗留标签、绑定文件，或误杀握手

- **位置**：`docs/design.md` 12.5（L1125–1132）、12.8（L1179–1183）；`packages/server/src/core/crew.ts` `doStart`（L675、L739–745）、`stopBot`（L349–359）、`deleteBot`（L373–401）、`reconcile`（L1668–1696）。
- **场景**：
  1. **Abort 后漏清理**：现有 `doStart` L740 遇到 `abort.signal.aborted` 直接 `return`，把清理推给 `stopBot`/`deleteBot` 的 `if (rt.terminal) dispose(rt.terminal)`。若 `doTakeover` 在 `hc.label` 已执行、但 `rt.terminal` 尚未赋值前被 `stopBot`/`deleteBot` 中止（或换终端时 `rt.terminal` 还是旧终端），`stopBot`/`deleteBot` 不会清理新终端的标签和绑定文件；该终端永久卡在 `hidden`（「已经是 Crew 的 bot」）。
  2. **`reconcile` 误中止握手**：反之，若在 `hc.label` 完成前就把 `rt.terminal` 设成目标地址，此时恰好来了 `snapshot`（`missed` 或重连），由于终端还没打上 `crew=1`，它不在快照的 `byBot` 里；`reconcile` L1685 看到 `rt.phase === 'starting' && rt.terminal` 会立即调 `markStopped(b.id)` 把正在进行的接管打死。
  3. **重新接管（`startBot`）窗口**：`startBot` L343 先设 `rt.phase = 'starting'`，此时 `rt.terminal` 仍是上次放开保留的旧终端（无 `crew=1` 标签）；在 `lifecycle.run` 还没清空 `rt.terminal` 前来快照，同样触发 L1685 `markStopped`。
- **后果**：接管中途放开/删除后标签和绑定文件残留，终端被锁死无法再次接管；或握手被并发快照随机打断。
- **建议**：
  1. 在 `Runtime` 区分 `pendingTerminal` 与已打标标记（如 `tagged: boolean`），`reconcile` L1685 只在 `rt.tagged` 为真时才因「快照里没有」判停止。
  2. `doTakeover` 即使在 `abort.signal.aborted` 分支也要确保清理自己已打标/已写绑定文件的终端（`disposeTerminal` 做成幂等即可）。
  3. `reconcile` 对单个 bot 的变更（尤其是 `disposeTerminal` / `adopt` / `markStopped`）需与 `lifecycle` 状态协调，至少在 `rt.phase === 'starting'` 未打标前跳过该 bot。

---

### 6. `reconcile` 存在 4 处漏网路径：未处理 `running` 态快照、`finished` 接管终端、同 bot 多终端、以及跨机换终端后的旧机残留

- **位置**：`docs/design.md` 12.6（L1139）、12.8（L1179–1183）；`packages/server/src/core/crew.ts` `reconcile`（L1652–1697）、`pollMachines`（L1728–1743）。
- **场景**：
  1. **`running` 态收到快照未查 `foreground`**：事件流 `stream_down`/`missed` 期间 Agent 退回 `zsh`（丢了 `foreground` 事件），重连后 `reconcile` 对 `rt.phase === 'running'` 的 bot 走 L1678 `else if (t)`，直接 `applyTerminal` + `kick`，**不会**像 L1668 `stopped` 分支那样检测 Agent 退出，导致 bot 持续显示 `running`、绑定文件不删，直到下次发送才发现。12.8 只写了 `stopped`/adopt 路径，漏了 `running` 和 `starting` 路径。
  2. **已结束的接管终端被跳过**：`reconcile` L1661 只把 `t.state === 'live'` 放进 `byBot`，已结束（`finished`）的接管终端被直接忽略，导致 12.8 L1182「已结束的接管终端只删绑定文件」实际上不会执行，绑定文件泄漏。
  3. **`byBot` Map 覆盖同 bot 的多个终端**：若一个接管 bot 因离线放开后换了终端，快照里可能同时出现两个带 `crew.bot=<id>` 的终端；`byBot.set(id, t)` 只保留最后一个，另一个既不被清理，甚至可能盖掉真正活跃的终端。
  4. **跨机换终端后 `onlyMachine` 跳过旧终端**：bot 从 `agent103/t24` 离线放开后换到本机 `t5`（`b.machine` 变成 `null`）；之后 `agent103` 恢复，`pollMachines` 调 `reconcile(terms, 'agent103')`，L1664 `if (b.machine !== onlyMachine) continue` 直接跳过该 bot，`agent103/t24` 的标签和绑定文件永远不被清理。
  5. **本机不在 `firstSeen` / `cameBack`**：`pollMachines` L1713 跳过 `this.localName`，若删除本机 bot 时 `cleanupRemote` 失败或崩溃，重启后不会像远程机那样按 `deletedBotIds` 补清本机的 `~/.crew/term/`。
- **后果**：绑定文件泄漏、旧终端永久卡在 `hidden`、事件流断线后未能及时放开已退出的 Agent。
- **建议**：
  1. `reconcile` 中把 `byBot` 改为 `Map<string, HcTerminal[]>`：凡是 `t.state !== 'live'` 或不属于当前活跃/`briefedTerminal` 的多余终端（**不受 `onlyMachine` 过滤限制**），一律调 `disposeTerminal(t)`（接管终端只摘标签+删绑定，不 kill/不 rm）。
  2. `else if (t)`（`running`/`starting`）分支同样校验接管终端的 `foreground`（agent + pid）和 `labels['crew.bot'] === b.id`，不满足立即走「Agent 退出」放开流程。
  3. Server 启动首次对账时，也对本机补跑一次 `deletedBotIds` 的 `cleanupRemote(null, id)`（或 `disposeTerminal`）。

---

### 7. 「放开」时发 `<crew-release>` 未纳入不变式 2、会阻塞 `stop`/`delete` 最长达 60–90 秒，且会唤醒 Agent 烧 token

- **位置**：`docs/design.md` 12.6（L1136）、12.8 表格「停止」（L1174）和「删除」（L1176）；`packages/server/src/core/crew.ts` `stopBot`（L349–359）、`deleteBot`（L373–401）。
- **场景**：
  1. 12.6 发送前检查清单列了 DM、群回合、转发回合、审批附言、接管说明，**漏了 `<crew-release>`**。若放开时 Agent 已退出但事件未到，凭缓存判断「空闲」会把 `<crew-release>` 发进 `zsh`（含 `<`/`>` 重定向符！）。
  2. `stopBot` 和 `deleteBot` 都 `await this.lifecycle.run(...)`。若在其中同步 `await hc.send(terminal, '<crew-release>...')`，当用户正在终端打字时，`hc.send` 会卡住 3–60 秒（超时 90 秒），导致界面点「放开」或「删除」长时间无响应。
  3. 若在握手未完成（`phase === 'starting'`）时点放开，发送 `<crew-release>` 完全不合理；且发给空闲的 Claude/Codex 会触发一次完整 LLM 回合，既花用量，又把用户刚要接手的终端变成 `working`。
- **后果**：违反不变式 2（发进 shell），阻塞 HTTP 请求，破坏用户马上继续使用终端的体验。
- **建议**：
  - **推荐直接取消 `<crew-release>`**：删掉绑定文件后，Agent 万一再调 `crew` 会立即收到退出码 2 的明确错误（「这个终端不在 Crew 里，不要再执行 crew 命令」），已足够自解释且零风险、零延迟、零用量。
  - 若一定要保留，必须满足：仅当 `wasRunning && !rt.occ` 且 `hc.get` 确认前台仍是原 PID 的 Agent 且 `status.state === 'idle'`，用 `if: 'idle'` 异步 fire-and-forget 发送，绝不阻塞 `stop`/`delete`（且删除已停止的 bot 时绝不发送）。

---

### 8. 12.6「用户直接在终端让 Agent 干活时 Crew 不投递」与现有 `canDeliver()` 矛盾

- **位置**：`docs/design.md` 12.6「终端前的人」（L1145）、8.5（L515）；`packages/server/src/core/crew.ts` `canDeliver`（L796–805）。
- **场景**：
  - 12.6 声称：「用户直接在终端里让 Agent 干活时，Agent 处于 working，Crew 不投递（10.5 的准入），不冲突。」
  - 但 `crew.ts` L796–805 的 `canDeliver()`（DM 投递）**只拦截 `blocked`，不拦截 `working`**（8.5 允许 working 时继续投递 DM）。10.5 拦截 `working` 的只有 `canLease()`（群回合和转发回合）。
  - 因此当用户在终端前直接让 Claude 干活（`working`，且 `!rt.occ`）时，手机上发一条 DM，Crew 会立刻调用 `terminal.send` 插进用户正在跑的会话。
- **后果**：规格与代码不符，Crew 的 DM 会打断/混入用户在终端里直接发起的任务。
- **建议**：
  - 在 `canDeliver(id)` 中对接管 bot（`b.origin === 'takeover'`）补充条件：当 `!rt.occ && rt.status?.state === 'working'`（用户在终端发起的执行）时不投递，等回到空闲再投（或者干脆让接管 bot 的 DM 统一不向 `working` 状态投递，按 `canLease` 准入，彻底避免冲突）。

---

### 9. 绑定文件权限与删除竞态：`writeTextAtomic` 不会 `chmod 600`，且无条件删文件会误删后来接管该终端的另一个 bot 的绑定

- **位置**：`docs/design.md` 12.4（L1106–1112）、12.8（L1183）；`packages/server/src/herdr/machine-ops.ts` `writeText`（L49–53）、`writeTextAtomic`（L55–60）。
- **场景**：
  1. **权限不是 600**：`RealMachineOps.writeTextAtomic` 先调 `writeText(tmp)`，其中 `this.hc.writeFile` 由 `hc` 进程建文件，权限取决于 `hc` 的 umask（通常 `0644`），`mv` 后仍是 `0644` 而非 12.4 要求的 `0600`；且 `hc schema` 注明 `file.write` 会跟随已有符号链接（`.t24.tmp` 固定名）。该文件含明文 `botToken`。
  2. **无条件删除误伤其他 bot**：bot A 接管 `t5`，因手动摘标或延迟清理，bot B 随后接管了 `t5` 并写入 `~/.crew/term/t5`（`bot=B`）。随后 bot A 的异步 `disposeTerminal` / `finished` / `deleteBot` 直接 `rm -f ~/.crew/term/t5`，把 bot B 正在用的绑定文件删掉了。
  3. **终端失踪 / `hc` 重启后短地址复用残留**：`hc` 重启后 `t1` 被复用，而旧的 `~/.crew/term/t1` 未被清理（`reconcile` 在终端彻底消失走 `else if (rt.phase === 'running' | 'stopped')` 时没有删绑定文件），导致一个未接管的新终端 `t1` 自动冒充旧 bot。
  4. **`cleanupRemote` 匹配风险**：12.8 L1183 要求删 `~/.crew/term/` 下「内容是这个 bot 的绑定文件」，若用子串 `grep` 匹配 `bot=dev`，会误删 `bot=dev-2`。
- **后果**：token 文件权限过宽；其他 bot 的绑定文件被误删导致 `crew say` 报「不在 Crew 里」；短地址复用时未接管终端串身份。
- **建议**：
  1. `writeTextAtomic`（或新增 `writeSecretAtomic`）在 `mv` 前对临时文件显式 `chmod 600`，先 `rm -f "$tmp"` 或使用随机临时名防符号链接，并确保 `~/.crew/term` 是 `0700` 目录。
  2. 所有删除 `~/.crew/term/<short>` 的路径（`disposeTerminal`、`reconcile`、`cleanupRemote`）统一使用**条件删除**（POSIX sh 读第一行严格等于 `bot=<id>` 才 `rm -f`）。
  3. `reconcile` 发现接管 bot 的终端彻底消失（不在快照中）以及收到 `lost` 事件时，同样执行条件删除 `~/.crew/term/<short>`。

---

### 10. `crew.sh` 身份解析优先级（`CREW_BOT` 优先于绑定文件）在继承旧环境变量时会串身份

- **位置**：`docs/design.md` 12.4（L1107–1109）；`packages/cli/crew.sh` `check_env`（L87–95）、`notify`（L71–80）。
- **场景**：
  - 用户从某个带 `CREW_BOT=old` 的 shell（或曾手动 export 过 `CREW_BOT`）里启动了 Agent，再把该终端接管成 `new-bot`。
  - 按 12.4「`CREW_BOT` 非空就照旧用环境变量」，`crew.sh` 会忽略 `~/.crew/term/$HC_TERMINAL_ID`，以 `old` 的身份写 `outbox/old/`，导致 `new-bot` 的回复全部被拒（会话不属于 `old`），甚至在同群里**冒充 `old` 发言**。
  - 同时，现有 `notify()` 直接读 `$CREW_URL` 和 `$CREW_TOKEN`，如果 `check_env` 只覆盖了 `bot` 而没一并覆盖用于 `notify` 的 `url`/`token`，或混用了环境变量里的旧 `CREW_URL`/`CREW_TOKEN`，通知会发到错误地址或 401。
- **后果**：接管终端静默写错 outbox 或冒充其他 bot。
- **建议**：
  - **反转优先级**：只要 `HC_TERMINAL_ID` 符合 `^t[0-9a-z]{1,12}$` 且 `~/.crew/term/$HC_TERMINAL_ID` 存在，就**优先使用绑定文件**（同时覆盖 `bot`、`url`、`token`，不与环境变量混用）；否则再回退到 `CREW_BOT`/`CREW_URL`/`CREW_TOKEN`。
  - Crew 自建的 bot 不写绑定文件，因此天然回退到环境变量，100% 兼容且无冲突。

---

### 11. 接管终端在 `reconcile` 未接回时漏调 `resumeRelay()` 和 `pull()`，会导致转发回合永久死锁

- **位置**：`docs/design.md` 12.6（L1139–1140）、12.8（L1180–1181）；`packages/server/src/core/crew.ts` `reconcile`（L1668–1674）、`pump`（L825）、`resumeRelay`（L1428–1446）、`onHcEvent('finished')`（L1596）。
- **场景**：
  1. 接管 bot 正在执行一个转发回合（`relays.jsonl` 里 `state: active`），期间 Server 重启（或机器断线），同时该终端里的 Agent 退回 `zsh`。
  2. Server 启动时恢复 `rt.relay = { ..., task: null }`（L232）。随后 `reconcile` 看到该终端带 `crew.takeover=1` 但前台已是 `zsh`，进入不接回分支（对应 L1669–1673）：`disposeTerminal` → 发 notice → `continue`。
  3. 因为直接 `continue`，**既没调 `resumeRelay(b.id)`，也没调 `pull(b.id)`**。
  4. `rt.relay` 永远非空且 `task === null`，`pump()` L825 因 `rt.relay` 存在直接返回——即使之后用户重新接管或换终端，**该 bot 的 DM、群回合、转发回合全部永久卡死**，且 `relays.jsonl` 的 active 记录永不收尾。
  5. 同理，运行时收到 `foreground` 事件（Agent 退出），12.6 也漏写了调用 `this.pull(id)`（而 `finished` 事件在 L1596 会拉一次，防 Agent 在 Codex 沙箱下最后一条 `crew say` 未拉取）。
- **后果**：bot 调度器永久死锁；Agent 退出前最后一条消息可能漏拉。
- **建议**：
  1. `reconcile` 的所有非接回（`disposeTerminal`）分支以及 `doTakeover` 握手完成（同 `doStart` L735）都必须调用 `this.resumeRelay(b.id)` 和 `this.pull(b.id)`。
  2. 运行时 `foreground` 触发「Agent 退出」放开时，同样调用 `this.pull(id)`。

---

### 12. 放开 / Agent 退出时未清空 `briefedTerminal`、`tokenHash`、`wantRunning`，存在跳过重握手与旧 token 残留风险

- **位置**：`docs/design.md` 12.6（L1139–1140）、12.8（L1174–1175）；`packages/server/src/core/crew.ts` `stopBot`（L349–359）、`doStart`（L684）。
- **场景**：
  1. 接管 bot 点「放开」时机器恰好离线（标签和绑定文件暂时没删掉），现有 `stopBot` 只设 `wantRunning = false`，不清空 `briefedTerminal` 和 `tokenHash`。
  2. 期间该终端上的进程仍拿着旧绑定文件里的旧 `token` 能继续调 `/bot/notify`。
  3. 之后机器恢复、用户点「重新接管」若复用 `doStart` L684（`t.address === b.briefedTerminal`），会直接 `adopt()` **跳过重新握手**且沿用旧 token（哪怕之前已发过 `<crew-release>` 或中间会话被清空）。
  4. Agent 退出时若不把 `wantRunning` 置 `false`、不清空 `briefedTerminal` 和 `takeoverPid`，一旦 `disposeTerminal` 失败且用户重开了 Agent，下次对账会未经用户同意直接接回。
- **后果**：放开后 token 未作废；重新接管可能跳过握手；Agent 退出后可能被意外自动接回。
- **建议**：
  - 接管 bot 放开（`stopBot`）与 Agent 退出时，除 `disposeTerminal` 外，必须把 `briefedTerminal: null`、`takeoverPid: null`、`tokenHash: null`、`wantRunning: false` 持久化到 `bot.json`。

---

### 13. 跨机器 / 跨 Agent 换终端（`POST /api/bots/:id/takeover`）未定义旧机器清理与元信息更新

- **位置**：`docs/design.md` 12.5（L1118–1119、L1123）、12.8（L1175）；`packages/server/src/core/crew.ts` `cleanupRemote`（L1750–1755）、`finishRelay`（L1405–1425）、`whoamiText`（L1489–1512）。
- **场景**：
  - 12.5 允许 `stopped` 的接管 bot 通过 `POST /api/bots/:id/takeover {terminal}` 换到另一个终端，但未限定是否可以跨机器（本机 ↔ `agent103`）或跨 Agent（`claude` ↔ `codex`）。
  - 如果换到了另一台机器 B：
    1. 旧机器 A 上的 `outbox/<id>`、`rejected/<id>`、`turn/<id>`、`whoami/<id>`、`term/<oldShort>` 既不会被拉取也不会被清理；日后 `deleteBot` 只清 `b.machine`（机器 B），机器 A 永久残留垃圾和敏感文件。
    2. 如果该 bot 还有未收尾的 `RelayRun`（原本在机器 A 上），`finishRelay` 调 `flushOutbox(id)` 和 `writeMarker(id, '')` 会去查新的 `b.machine`（机器 B），漏掉机器 A 上的回复和转发标记。
    3. `b.agent`、`b.cwd`、`b.machine`、`b.permissionMode` 变化后，需要同步刷新 `bot.json` 和所有 bot 的 `whoami`（`markWhoamiAll`）。
- **后果**：跨机换终端导致旧机文件泄漏、未拉取消息丢失、活跃转发回合在错误机器上收尾。
- **建议**：
  - 规格明确做出二选一并在代码落实：
    - **方案 A（推荐）**：允许换到任意机器/Agent，但换机前先尝试对旧机器 `flushOutbox` + `cleanupRemote`（若旧机离线且有未收尾 `rt.relay`，返回 `409 BOT_BUSY` 或把旧机记入待清理列表 `pendingCleanupMachines` 待上线补清），并更新 `machine`/`agent`/`cwd`/`permissionMode`/`terminalWhere` 后调 `markWhoamiAll()`。
    - **方案 B**：首版限制 `POST /api/bots/:id/takeover` 只能换到同一机器（否则 400），消除跨机 outbox/relay 迁移复杂度。

---

### 14. `ibot` `manager.json` 读取「读不到就当没有」属于 fail-open，且 `config.ts` 会把 `ibotRunsDirs` 写丢

- **位置**：`docs/design.md` 12.3（L1091、L1099–1100）；`packages/server/src/config.ts` `CrewConfig`、`loadOrInitConfig`（L7–16、L67–85）。
- **场景**：
  1. 12.3 写明：`config.ibotRunsDirs[machine]` 配了时读 `manager.json`，「**读不到就当没有**」。若远程机短时卡顿、超时、权限错误或 `manager.json` 正在写入解析失败，按「没有」处理会让 **ibot 的 manager 终端直接出现在候选列表里并允许被接管**。
  2. `config.ts` 的 `loadOrInitConfig` 是白名单拷贝字段，未列出 `ibotRunsDirs`；只要用户删除任何一个 bot 触发 `saveConfig()`，手配在 `~/.crew/config.json` 里的 `ibotRunsDirs` 就会被**静默清空**！
  3. 12.3 仅检查名字/模板以 `ibot-` 开头，若名字恰好是 `ibot` 会漏过；且 `manager.json` 里若存了带机器前缀的地址（如 `agent103/t24`）或本机配置键用了 `local` vs 实际 `core.name`，字符串直比会失效。
- **后果**：ibot 的 manager 可能被误接管，违背 `CLAUDE.md` 红线。
- **建议**：
  1. **Fail-closed**：读取 `manager.json` 只有明确返回 `not_found` 时才当没有；超时/IO/JSON 解析错误时，对该机器上的候选一律隐藏并标注原因（「无法读取 ibot manager.json，暂不可接管」），`POST /api/bots/takeover` 也拒绝（503 `HERDR_UNAVAILABLE`），且读超时设短（3–5 秒）免得拖慢其他机器。
  2. 把 `ibotRunsDirs?: Record<string, string>` 正式加入 `CrewConfig` 并在 `loadOrInitConfig` 中保留（同时规范本机键支持 `this.localName`）。
  3. 名字/模板规则改为 `=== 'ibot' || startsWith('ibot-')`；比对 `manager.json` 的 terminal 时统一剥离机器前缀取短地址。

---

### 15. `approvals.resolve` 按键前未复核 `foreground`；发送前 `hc.get` 对各调用方与异常情况的处理不完整

- **位置**：`docs/design.md` 12.6（L1136–1142）；`packages/server/src/core/approvals.ts` `resolve`（L235–245）；`packages/server/src/core/crew.ts` `deliverOne`、`sendTurn`、`runRelay`、`sendApprovalNote`。
- **场景**：
  1. **审批按键**：`approvals.ts` L238 在 `e.statusMs === null` 时只查 `t.state === 'live' && t.status === null`，Agent 退出回 `zsh` 后 `status` 恰好也是 `null`；即便是 `statusMs !== null`，如果事件漏掉，按键前也应复核接管终端的 `foreground`（agent + pid）及 `labels['crew.bot'] === botId`。
  2. **手动摘除 `crew=1` 标签导致事件失联**：12.6 L1142 只提了 `labels` 事件里 `crew.bot` 被摘掉。若用户执行 `hc label <t> crew=`，终端不再匹配 `events.subscribe({ labels: { crew: '1' } })` 过滤器，后续 `status`/`turn`/`foreground` 事件可能彻底收不到；但只要发送前 `hc.get` 同时校验 `t.labels['crew.bot'] === id && t.labels['crew.takeover'] === '1'`，就能在发文字前立刻发现并放开。
  3. **发送前 `hc.get` 失败的语义缺失**：若 `hc.get` 报 `unavailable`/`disconnected`/`timeout`，绝不能跳过检查直接发，也不能误判为「Agent 已退出」而摘标签删绑定；必须按临时失败处理。
  4. **非 DM 调用方没有 `queued` 状态**：12.6 L1137 笼统写「回到 queued」，但 `sendTurn`（群回合）应返回 `{ kind: 'failed' }`、`sendApprovalNote`（群审批附言）应标 `failed` 并留 notice（群消息不走 DM 队列）、`doTakeover` 应中止接管并 `disposeTerminal`；只有 DM 和 `runRelay` 的消息才回到 `queued`。
- **后果**：实现者各自发挥导致状态机出错（例如审批附言被设成 `queued` 永远无人投递，或网络抖动误放开正常运行的接管 bot）。
- **建议**：
  - 封装统一的 `verifyTakeoverTerminal(botId, terminal)`，返回三态：`ok` / `exited`（Agent 退出或标签已摘）/ `transient`（机器离线或 hc 不可达），并在规格中明确 5 个发送点 + `approvals.resolve` 对 `exited` 和 `transient` 的各自处理。

---

### 16. Claude 回合结束后 `status` 变为 `null`，会导致候选列表「神秘消失」且接管握手/校验误报 409

- **位置**：`docs/design.md` 10.5（L707）、12.1（L1065）、12.3（L1088）、12.5（L1122、L1128）。
- **场景**：
  1. 10.5 和 12.1 已实测：Claude Code 完成一轮对话后，`status` 会变成 `null`（`FakeHerdr` 的 `nullAfterTurn: true` 也是直接停留在 `null`）。而第 12 节最核心的使用场景恰恰是「在目录里聊了半天的 Claude 会话」。
  2. 12.3 要求 `status.app` 是 `claude-code`/`codex`，当 `status` 为 `null` 时 `status.app` 不存在，该终端**既不进 `candidates`，也不进 `hidden`**，直接从界面消失。
  3. 12.5 同步校验和步骤 3 都要求 `status` 是 `idle` 或 `done`，`null` 返回 409 `BOT_BUSY`「等它空闲再接管」——但此时它本来就是空闲的，且握手步骤 3 若复用 `doStart` L728 的 `r.turn > briefTurn && isQuiet(r.status)`，在 `done → turn → null` 时序下还会卡满 3 分钟超时。
- **后果**：用户最常想接管的空闲 Claude 会话在列表里找不到，或接管时莫名报「等它空闲」/握手超时。
- **建议**：
  1. 在真机 `hc 0.1.23` 复核 Claude 聊完一轮后的 `status` 与 `reported` 字段（`hc schema` 的 `Terminal` 有 `reported: boolean` 表示是否发过 OSC 7501）。
  2. 候选列表里，前台是 `claude`/`codex` 但 `status === null` 的终端不要静默丢弃——至少放进 `hidden` 说明原因（如「未上报空闲状态，可能在启动确认界面或刚结束回合」）；若实测空闲 Claude 确实长期停在 `status === null && reported === true`，需定义其可接管条件（如读屏确认无光标菜单）。
  3. 接管握手步骤 3 改用与 `checkOcc` 一致的结束判定（`rt.turn > turnBefore && !busy && rt.turnState !== 'working' && rt.turnState !== 'blocked'`），并在 `hc.send` **之前**记录 `turnBefore = t.turn`（避免热会话回复 `ok` 极快、在 `hc.send` 返回前 `turn` 就已递增，导致 `r.turn > sent.turn` 永不成立而超时 3 分钟），同时在握手期间遇到 Codex `blocked` 时推进基准 `turn`。

---

## P2（契约遗漏、边界细节、规格表述不清）

### 17. `crew.sh` 解析绑定文件与 `curl -K -` 的健壮性细节未写清

- **位置**：`docs/design.md` 12.4（L1107–1109）；`packages/cli/crew.sh` `notify`（L71–80）、`check_env`（L87–95）。
- **场景**：
  1. `crew.sh` 解析 `bot=<id>` / `url=<publicUrl>` / `token=<botToken>` 时，如果实现者用 `cut -d= -f2` 或 `IFS== read -r k v`，遇到含 `=` 的 URL 查询参数或 base64 token 会被截断。
  2. 绑定文件最后一行若没有换行符，普通的 `while IFS= read -r line` 会漏读最后一行；含 `\r` 会污染值。
  3. `notify()` 用 `printf 'header = "Authorization: Bearer %s"\n' "$token" | curl ... -K - "$url/bot/notify"`：若 `token` 含 `"` 或 `\` 会破坏 `curl -K` 语法；若 `url` 以 `-` 开头会被 `curl` 当作选项。
- **后果**：解析脆弱、不同 shell（macOS `sh` / Linux `dash`）下可能异常。
- **建议**：
  - 规格补充实现约束：`while IFS= read -r line || [ -n "$line" ]` 逐行读取，用 POSIX 参数展开 `${line#bot=}` / `${line#url=}` / `${line#token=}` 取值；校验 `url` 匹配 `http://* | https://*`、`token` 不含 `"`/`\`/空白，`curl` URL 前加 `--`。

---

### 18. 契约与界面（12.9 / 12.11）存在多处缺口，前后端会各自理解

- **位置**：`docs/design.md` 12.3（L1082–1097）、12.5（L1117–1123）、12.8（L1175）、12.9（L1185–1191）、12.11（L1209–1213）；`packages/shared/src/{models,api}.ts`；`packages/server/src/herdr/real.ts` L246。
- **具体缺口**：
  1. **缺 `terminalWhere` 字段**：12.11 要求 bot 列表和资料显示「机器 / 地址 / where」，但 12.9 的 `Bot` 只加了 `origin`，没有 `terminalWhere?: string`，前端拿不到 `where`。
  2. **`start` 409 错误码未区分**：12.8 要求重新接管失败返回 409 让前端打开换终端候选列表，但现有 409 只有 `BOT_BUSY` / `BOT_EXISTS` / `BOT_OUTDATED` / `APPROVAL_STALE`。如果原终端还活着只是正忙（`working`/`blocked`），应返回 `BOT_BUSY`（提示「等空闲再试」）；如果原终端已不可用（Agent 退出/终端关闭/被别人接管），需要独立错误码（如 `TAKEOVER_UNAVAILABLE`）触发前端打开候选列表。
  3. **`TakeoverCandidate` 契约未定型**：`machine` 在本机是 `null` 还是 `localName`（需与 `/api/machines`、`Bot.machine` 对齐）？`state` 的枚举类型是什么？`hidden` 是否带 `title`/`where`/`agent` 方便前端折叠展示？`TakeoverRequest` 的 `role`/`persona` 是否同 `CreateBotRequest` 默认 `''`？
  4. **终端地址正则与规范化**：12.9 正则 `^([a-z0-9][a-z0-9._-]{0,63}/)?t[0-9a-z]{1,12}$` 不允许大写字母（部分 macOS 主机名含大写）；若调用方传 `<localName>/t8` 而 hc 事件发 `t8`，会导致地址不匹配——Server 应始终以 `hc.get` 返回的规范 `address` 为准，并把 `machine === this.localName` 归一为 `null`。
  5. **`terminal.list` 调用方式**：12.3 写「对本机和每台在线机器 `terminal.list`」，但 `hc schema` 中 `terminal.list` 没有 `on` 参数，一次调用即返回本机与所有已连接远程机器的终端；只需给 `HerdrClient.list` 增加可选 `all` 参数（默认 `true`，候选列表传 `false`）。
- **后果**：前后端联调返工，或主机名含大写/本机带前缀时校验失败。
- **建议**：在 12.9 补齐上述字段、错误码与地址规范化规则。

---

### 19. 零散细节：`permissionGuess`、二进制名、`takeoverPrompt` 矛盾、`whoami` 时机、`labels` 自触发与 `FakeHerdr`

- **位置**：`docs/design.md` 12.3（L1088、L1096–1097）、12.5（L1127、L1130）、12.6（L1142）、12.7（L1156–1166）、12.10/12.12；`packages/server/src/core/prompts.ts`（L30）；`packages/server/src/herdr/fake.ts`（L305、L477、L533–554）。
- **场景与后果**：
  1. **二进制路径与 `permissionGuess`**：本机 `claude` 是指向 `~/.local/share/claude/versions/2.1.311` 的软链，部分 Linux/npm 安装下 `argv[0]` 可能是 `node`（`argv[1]` 才是 `claude`/`codex`）或版本号；另 `permissionGuess` 漏了 `--permission-mode=bypassPermissions` / `--permission-mode=acceptEdits`（等号写法）以及 Codex 的 `-a never` / `--ask-for-approval never` / `--full-auto` / `-s danger-full-access`。
  2. **`takeoverPrompt` 文案自相矛盾**：12.7 复用 `briefPrompt` 正文，但 `briefPrompt` L30 写着「你在终端里打印的任何内容用户都看不到」，与接管开头「直接在终端里输入的……照常在终端里回答，不需要 crew say」直接冲突。
  3. **`whoami` 写入时机**：12.5 步骤 2 写 `whoami` 时 `briefVersion` 尚未升到 3，`whoamiText` 会写出「能收发 bot 消息：否（重启后启用）」；步骤 4 完成后必须补调 `markWhoami([id])`，新建接管 bot 还需 `markWhoamiAll()` 让其他 bot 看到它。
  4. **`labels` 事件自触发**：Crew 自己调 `disposeTerminal` 摘标签时 hc 可能推 `labels` 事件，需忽略自己发起的摘标，避免重复发「标签被手动摘掉，已放开」的 notice。
  5. **`FakeHerdr` 身份读取**：现有 `FakeHerdr` 全部从 `t.env.CREW_BOT` 取 bot id，实现接管测试时需改成与 `crew.sh` 一致（优先读虚拟文件系统 `~/.crew/term/<short>`），才能真正验证绑定文件生命周期。
  6. **放开后的 `/screen`**：接管 bot 放开后保留 `terminal`，需确认是否允许通过已放开 bot 的 `/screen` 继续查看用户终端（或已放开时提示/拒绝）。
- **建议**：在修订稿中逐项补齐说明，并在 12.10 补充「并发双请求接管同一终端」「放开后再用另一个 bot 接管同一终端」「Agent 退出后重开新 PID 会话」「`reconcile` 遇到 running 态已退出 Agent 与活跃转发回合」四类核心单测。

---

结论：改完再开工。

## 第一稿：codex

1. **[P0] 放开后再删除，会重新落入 kill/rm 分支。**
   **位置：**[12.2](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1074)、[12.8](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1174)。
   **场景：**放开时删除 `crew.takeover=1`，但保留 `bot.terminal`；随后删除 bot，`disposeTerminal` 再查终端标签，已经没有接管标记。现有 [stopBot/deleteBot](/Users/zhengxiwan/ide-workspace/icrew/packages/server/src/core/crew.ts:349) 都会处理保留的终端地址。并发清理、摘标签后崩溃再恢复也有同类问题。
   **后果：**用户终端被 kill/rm，直接违反不变式 1。
   **建议：**把“用户拥有的终端”与“当前 Crew 绑定”分开记录；保护依据不能随解绑消失。解绑必须幂等，标签读取失败或归属不明时不得退回 kill；删除只能处置仍属于本次绑定的终端。

2. **[P1] 按 bot 串行不能防止两个 bot 同时接管同一个终端。**
   **位置：**[12.5](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1121)。
   **场景：**两个不同 id 的请求同时通过同步校验，各自在自己的生命周期队列里执行；发送前的再次复核只检查前台和状态，没有重新核对完整候选条件及归属。
   **后果：**后一次覆盖 `crew.bot` 和绑定文件，两个 bot 却都可能完成握手并投递；旧 bot 放开、握手失败或对账时还能删掉新 bot 的绑定。
   **建议：**按规范化后的机器、终端身份加独占锁，覆盖复核、认领、握手和解绑；绑定增加 generation，所有写入、发送和清理都检查 owner 与 generation。对账、删除也必须遵守同一规则。

3. **[P1] “发送前检查”不能覆盖已在途的发送，风险窗口并非只有几毫秒。**
   **位置：**[12.6](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1136)、[12.8](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1174)。
   **场景：**查到 Agent 后调用 `terminal.send`，随后 Agent 退出或用户放开。现有 [RealHerdr.send](/Users/zhengxiwan/ide-workspace/icrew/packages/server/src/herdr/real.ts:222) 注明 hc 最多等待草稿 60 秒；现有发送也不受生命周期 AbortController 取消。
   **后果：**放开返回之后仍可能注入文字；若发送实际落地时已回到 shell，就违反不变式 2。只在 `await` 返回后检查 abort 无法撤回文字。
   **建议：**明确在途发送的取消、排空和放开完成条件；核实 hc 能否在实际写入前按预期前台进程及绑定代次复核。若底座无法保证，应明确降低不变式的保证范围，不能以“几毫秒窗口”概括当前行为。

4. **[P1] `<crew-release>` 遗漏了前台复核，并与解绑顺序冲突。**
   **位置：**[12.6 的发送清单](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1136)、[放开流程](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1174)。
   **场景：**放开时只按“Agent 空闲”决定发送 release；foreground/status 事件丢失时，缓存可能仍显示空闲，实际已经是 shell。表格还先写 `disposeTerminal`，再写发送 release。
   **后果：**release 文字进入 shell，或解绑后仍向已经交还用户的终端发送。
   **建议：**release 必须走统一发送入口，在仍持有本次绑定时复核前台、状态和取消标志；明确先发送还是先解绑，以及失败时的行为。无法确认就省略这条提示。

5. **[P1] 重新接管同一终端时，旧握手凭证会被误认成本次握手成功。**
   **位置：**[12.5 第 4 步](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1130)、[12.8 对账](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1179)。
   **场景：**原终端曾握手成功，放开后重新接管；规格没有要求先清除旧 `briefedTerminal`。新流程打完标签、尚未完成绑定或握手就崩溃，恢复时仍满足 `wantRunning + briefedTerminal == terminal`。
   **后果：**`adopt()` 直接 ready 并消费队列，但本次握手没有完成，绑定文件甚至可能不存在或与 tokenHash 不一致。
   **建议：**持久化本次绑定的 pending/ready 状态及 generation；恢复只能认可同一 generation 的完成凭证。重新接管开始前必须使旧完成凭证失效，明确 tokenHash、绑定文件和 ready 的提交顺序。

6. **[P1] 只比较 Agent 名称，无法区分原会话与后来启动的新会话。**
   **位置：**[12.4 绑定键](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1106)、[12.6](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1139)、[12.8 接回](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1180)。
   **场景：**断线期间原 Claude 退出，用户在同一 shell 启动另一个 Claude；恢复快照仍是同地址、同 agent，现有规则会直接接回。绑定文件也只有短地址，没有会话代次；规格未说明 core/session 更换后短地址是否可能复用。
   **后果：**旧 bot 的队列、身份和回合进入用户新开的会话，残留绑定也可能被新终端继承。
   **建议：**记录并核对终端实例及 Agent 进程实例身份，至少利用已返回的 pid，并说明 PID/短地址复用的处理。实例变化必须重新由用户确认接管；绑定命名空间和启动清扫也应覆盖 core/session 变化。

7. **[P1] ibot manager 检测失败时默认放行，会把保护失效伪装成可接管。**
   **位置：**[12.3](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1091)。
   **场景：**配置路径写错、权限失败、RPC 超时、文件截断或 JSON 损坏，都被“读不到就当没有”吞掉；没配置的机器同样无法排除无标签的 manager。无 parent 也不能证明没有其它程序控制终端。
   **后果：**manager 或其它控制器正在使用的 Agent 被列为普通候选，Crew 注入说明和消息，破坏原控制协议。
   **建议：**区分“明确不存在”与“无法核实”；配置过但核实失败时禁止接管并显示原因。未配置及其它控制器无法识别的情况，应显示无法确认归属，并要求针对该终端明确确认；发送前复核不能只检查 agent 名称。

8. **[P1] “用户在终端工作时 Crew 不投递”与现有 DM 准入相反。**
   **位置：**[12.6](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1145)；现有 [canDeliver](/Users/zhengxiwan/ide-workspace/icrew/packages/server/src/core/crew.ts:795)。
   **场景：**用户直接让 Agent 干活，状态是 working；普通 DM 只排除 blocked，仍可发送。新增前台检查也会通过。
   **后果：**手机 DM 插入用户当前任务；规格声称的“不冲突”并未实现。
   **建议：**明确接管 bot 的 DM 是否也要求非 working，以及用户直接发起的执行如何纳入占用；不能仅引用 10.5，必须写出对 `canDeliver` 的差异规则。

9. **[P1] 跨机器换终端没有定义旧 outbox、群回合和转发回合的收尾。**
   **位置：**[12.5 换终端 API](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1118)、[12.8](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1175)。
   **场景：**旧机器离线时放开，再换到另一台机器。现有 [pullPass](/Users/zhengxiwan/ide-workspace/icrew/packages/server/src/core/crew.ts:1143)、[writeMarker](/Users/zhengxiwan/ide-workspace/icrew/packages/server/src/core/crew.ts:1315)、whoami 都取当前 `b.machine`，转发收尾也是如此。
   **后果：**更新 machine 后不再拉旧机器已保存的消息；旧绑定和标记残留；旧转发屏障可能在新机器上“成功”，提前结束账本。旧清理任务也可能干扰新绑定。
   **建议：**把绑定机器、终端、generation 固定到拉取和回合记录中；迁移前完成旧绑定的拉取屏障与收尾，或持久化待清理、待拉取的旧绑定，恢复后按旧位置处理。明确旧机器离线时是否允许迁移。

10. **[P2] `CREW_BOT` 无条件优先，会使接管绑定失效。**
    **位置：**[12.4](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1107)。
    **场景：**候选终端继承或手动设置过旧 `CREW_BOT/URL/TOKEN`；候选检查不检查这一点。接管后 `crew.sh` 始终走旧环境身份，放开后也不会因绑定文件删除而报“不在 Crew 里”。
    **后果：**消息写入另一个 bot 的 outbox，whoami 身份错误，甚至静默无人拉取。
    **建议：**定义环境身份与终端绑定冲突时的行为，不能静默优先；接管握手应实际验证 CLI 解析出的 bot 与本次绑定一致。环境模式也需要可验证的绑定来源。

11. **[P2] 对任意已有 Codex 会话，不能保证靠一次审批就能使用 outbox。**
    **位置：**[12.6 权限](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1149)。
    **场景：**已有会话可能采用禁止提权的审批策略，或其它受限执行环境；`permissionGuess=default` 不能区分。当前握手只要求回答 ok，不会验证 `crew` 是否能读绑定、写 outbox。
    **后果：**bot 显示 ready、群聊和转发能力开启，实际无法回传；“每次都会申请提权，选不再询问即可”的提示不成立。
    **建议：**接管握手加入通过真实工具执行的身份及回传验证；失败时给出具体处理方式，允许放开或由用户调整启动配置后重新接管。不要仅根据 argv 推测承诺可用。

12. **[P2] 适配层和恢复清扫契约不足，按文字实现会漏掉关键状态。**
    **位置：**[12.3](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1088)、[12.5 标签顺序](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1126)、[12.6 事件](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1141)。
    **场景：**候选依赖 `status.app`，但现有 [HcStatus/toStatus](/Users/zhengxiwan/ide-workspace/icrew/packages/server/src/herdr/real.ts:397) 会丢弃 app，第 12 节也未要求补入；正文要求处理 labels 事件，却只明确新增 foreground 事件。此外，先单独打 `crew.takeover=1` 后崩溃，该终端不在现有 `crew=1` 订阅及对账范围内；已摘标签但绑定文件未删时也一样。
    **后果：**候选判断无法执行，手动解绑事件可能失效，崩溃留下的标签或绑定文件无法被正常对账发现。
    **建议：**补齐 status.app、labels 事件及 label RPC 的类型和适配契约；定义不依赖 `crew=1/crew.bot` 的残留扫描与归属校验。测试加入每个标签/文件写删步骤后的崩溃点，以及快照、删除、解绑并发交错。

改完再开工。

## 第二稿：agy

# Crew `docs/design.md` 第 12 节（第二稿）第二轮评审

> 评审范围：`docs/design.md` 第 12 节（第二稿），对照 `docs/reviews/p2b-takeover-spec-review.md`（第一轮 agy 19 条、codex 12 条）及相关代码。

---

## 一、第一轮问题核对表（agy 19 条 + codex 12 条）

| 第一轮条目 | 主题 | 状态 | 说明（部分解决/未解决的缺口） |
|---|---|---|---|
| agy #1 + codex #3 | 不变式 2：3–60s TOCTOU 窗口、在途发送排空、hc 草稿说明 | **部分解决** | 引入 `: <<'CREW-...'` 保护行、`if: 'idle'`、`rt.inflightSend` 和根进程白名单，方向很好；还差：① `sendToTakeover` 中 `await verifyTakeover` 与 `rt.inflightSend` 登记之间有异步窗口（见新问题 #2）；② 根进程登录 shell `-zsh`/`-bash` 带前导 `-` 会被误拒（见 #7）；③ 放开等 90s 但 `BotState` 无 `releasing`（见 #6）。 |
| agy #2 + codex #1 | 不变式 1：正向标记 `crew.own`、放开后再删、手动摘标、`hc.get` 失败 | **部分解决** | 改为正向 `crew.own=1` + `killOwnTerminal` 已根治误杀用户终端；还差：存量兼容补标仅写了「启动对账时的活终端」，漏了启动时离线后恢复的远程机器及 `finished` 存量终端，且根进程应用 `basename`（见 #10）。 |
| agy #3 + codex #2 | 并发双 bot 接管同一终端 + `botByTerminal` 命中已停止旧 bot | **部分解决** | 新增 `terminalOwner`、`gen`、`takeovers.json` 并将事件路由切到 `terminalOwner`，核心已补齐；还差：① 12.8 同步校验含异步 `await`，缺「零 `await` 同步提交段」且 `gen` 分配时机与 12.3 矛盾（见 #4）；② `unbind` 的查 `crew.gen`→摘标缺终端级互斥（见 #3）。 |
| agy #4 + codex #6 | 记录并校验 `foreground.pid`、防新旧会话串线与短地址复用 | **部分解决** | 活跃期内已通过 `TakeoverBinding.pid` 和 `gen` 完整解决；还差：① 放开时 `unbind` 删掉了记录，12.9「重新接管」比对旧 `pid` 时无处可查（`StoredBot` 未存 `lastTakeoverPid`，见 #9）；② `takeovers.json` 清空后重启 `gen` 可能归零复用（见 #11）。 |
| agy #5 + codex #12 | 并发/崩溃恢复与适配层契约（`status.app`/`labels`/label RPC） | **部分解决** | 12.11 适配层契约与中止自清理已补齐；还差：① 12.9 对账无条件把 `binding`/`releasing` 送去 `unbind`，运行中来 `missed`/重连快照会误杀正在进行的握手或绕过 `rt.inflightSend`（见 #1）；② 12.3 与 12.6 对「先摘标签还是先删记录」矛盾（见 #3）。 |
| agy #6 | `reconcile` 4 处漏网（`running` 快照、`finished` 终端、多终端、本机 `deletedBotIds`） | **已解决** | 已改为直接遍历 `takeovers.json`（含 `cleanup`、不受 `onlyMachine` 以外过滤），并在 `running` 分支复核、启动时补清本机 `deletedBotIds`。 |
| agy #7 + codex #4 | 放开时 `<crew-release>` | **已解决** | 第二稿直接取消告别消息，删绑定文件后由 CLI 报错自解释。 |
| agy #8 + codex #8 | 接管 bot DM 准入与 `canDeliver` 冲突 | **已解决** | 12.7 明确接管 bot 的 DM 改按 `canLease` 准入（working/blocked/有占用时排队）。 |
| agy #9 | 绑定文件权限 `0600`、防符号链接、条件删除、失踪清理 | **已解决** | 新增 `writeSecretAtomic` 与 `removeIfBound(on, path, botId, gen?)`；注意实现不要把 token 放进 `machine.exec` 的 `argv`（见 #12）。 |
| agy #10 + codex #10 | `crew.sh` 绑定文件优先于 `CREW_BOT`、实测身份回传 | **已解决** | 12.4 已反转优先级（绑定文件优先且三项全取自文件），并新增 `crew hello` 实测。 |
| agy #11 | `reconcile` 非接回分支和 Agent 退出漏调 `resumeRelay`/`pull` | **已解决** | 12.6、12.8、12.9 已在所有非接回/退出/接管完成路径明确补齐 `pull` 与 `resumeRelay`。 |
| agy #12 + codex #5 | 放开 / Agent 退出清空 `briefedTerminal`、`tokenHash`、`wantRunning` | **部分解决** | 12.8 接管开始/失败与 12.9 放开已补全；但 12.6 L1180「Agent 退出」漏写了清空 `briefedTerminal = null` 与 `tokenHash = null`（见 #11）。 |
| agy #13 + codex #9 | 跨机器换终端清理与转发回合收尾 | **已解决** | 12.8 明确换终端限同一台机器（跨机 400）且要求无未收尾转发回合，同时更新 `agent`/`cwd`/`permissionMode` 并 `markWhoamiAll()`。 |
| agy #14 + codex #7 | `ibot` `manager.json` fail-closed、`config.ts` 保留字段、未知控制者确认 | **已解决** | 12.5 改为 5 秒超时 + fail-closed（仅 `not_found` 放行），`CrewConfig`/`loadOrInitConfig` 保留 `ibotRunsDirs`，并加必填 `confirmNotControlled: true`。 |
| agy #15 | `approvals.resolve` 复核、`crew` 摘标、`verifyTakeover` 三态与各调用方 | **部分解决** | 统一了 `sendToTakeover` 和三态；还差：① 12.6 L1177 `approvals.resolve` 把 `transient` 也当非 `ok` 直接 `expired`，与 4.5 冲突（见 #8）；② 表格缺「接管说明」发送返回 `unknown` 时的处理（见 #5）。 |
| agy #16 | Claude 回合结束后 `status === null` 候选消失与握手超时 | **部分解决** | 改用 `crew hello` 解决了握手问题；但 12.5 第 1 行仍要求 `status.app`，导致 `status === null` 仍被直接过滤，第 2 行「没有上报状态」成死代码，且第 2 行未拦截 `error` 与 12.8 冲突（见 #7）。 |
| agy #17 | `crew.sh` 解析与 `curl -K -` 加固 | **已解决** | 12.4 已写清 `while IFS= read -r ... || [ -n "$line" ]`、去 `\r`、参数展开、各字段校验及 `curl` 前加 `--`。 |
| agy #18 | 契约与界面缺口（`where`、`TAKEOVER_UNAVAILABLE`、地址规范化、单次 `list`） | **部分解决** | 大部分已补齐到 12.11；还差：① `BotState` 缺 `'releasing'`（见 #6）；② `POST /api/bots/:id/start` 在 PID 变化确认及原终端忙时的请求体/错误码未进 12.11（见 #9）；③ `HiddenTerminal.machine` 未写明 `string | null`（见 #14）。 |
| agy #19 | `permissionGuess`、`node` 包装、`takeoverPrompt`、`whoami`、`labels` 自触发、`FakeHerdr`、`/screen` | **部分解决** | 除 `labels` 自触发机制（12.6 L1183「先删记录」与 12.3 冲突，见 #3）和 `FakeHerdr` 需跳过保护行匹配正则（见 #12）外，其余均已解决。 |
| codex #11 | Codex 受限沙箱/策略无法执行 `crew` 时的握手实测与提示 | **已解决** | 新增 `crew hello <nonce>` 真实回传验证及超时沙箱提示。 |

---

## 二、第二稿的新问题与残留漏洞（按严重程度排序）

### P0（阻塞开工：并发破坏状态机或违反放开/不变式保证）

#### 1. `reconcile` 对 `binding` / `releasing` 无条件执行 `unbind`，会在运行中打死正常握手、并绕过「等在途发送结束」

- **位置**：`docs/design.md` 12.8 步骤 2（L1208）、12.9「对账」（L1230–1235）；`packages/server/src/core/crew.ts` `reconcile`（L1652–1697）。
- **场景**：
  - `reconcile` 不只在 Server 启动时跑，在运行期收到 `events` 重连、`missed` 快照或 `pollMachines` 的 `cameBack` 时**也会跑**。
  - **情况 A（握手中）**：用户正在接管一个 Codex/Claude 会话，当前处于 `binding`（等待用户在 3 分钟内批准第一张 `crew hello` 审批卡片）。此时事件流抖动重连或触发 `missed`，`reconcile` 按 12.9 L1233「`binding` → `unbind`，bot `stopped`，notice『接管没完成』」直接把正在进行的握手拆掉（直接与 12.8 L1208 冲突）。
  - **情况 B（放开中）**：用户点了「放开」，记录已改成 `releasing`，正在等 `rt.inflightSend` 结束（最长 90 秒）。期间来一次 `missed` / 重连快照，`reconcile` 按 12.9 L1234「`releasing` → 继续 `unbind`」直接绕过 `rt.inflightSend` 提前摘标删绑定，并与 `stopBot` 里的 `unbind` 并发竞争。
- **后果**：网络/事件流一抖就随机打断接管握手，或破坏「放开必须等在途发送结束」的承诺。
- **建议**：
  - 对账遍历 `takeovers.json` 时必须区分「本进程有活跃生命周期任务」与「Server 重启遗留记录」：
    - `binding`：**仅当 `rt.phase === 'stopped'`**（重启遗留，本进程没有在跑 `doTakeover`）才执行 `unbind` + notice；若 `rt.phase === 'starting'`，跳过（只有当已打标且快照中该终端已结束/前台换了时才中止握手）。
    - `releasing`：**仅当本进程没有正在等待的放开任务**（重启遗留）才由对账接手 `unbind`；本进程有 `rt.inflightSend` 时必须先等它结算。

---

#### 2. `sendToTakeover` 在 `await verifyTakeover` 与登记 `rt.inflightSend` 之间有异步窗口，放开完成后仍会发出 `terminal.send`

- **位置**：`docs/design.md` 12.6（L1159–1166）、12.9「停止」（L1225）；`packages/server/src/core/crew.ts` `deliverOne`（L865–899）、`runRelay`（L1371–1390）、`sendApprovalNote`（L638–658）。
- **场景**：
  1. `deliverOne` / `sendTurn` / `runRelay` / `sendApprovalNote` 进入 `sendToTakeover`：步骤 1 看到 `binding.state === 'ready'`；步骤 2 执行 `await verifyTakeover(binding)`（异步 `hc.get`）。
  2. 在等待 `hc.get` 返回期间，用户点击「放开」：`stopBot` 把记录改为 `releasing`，检查 `rt.inflightSend` 为 `null`（步骤 5 还没执行！），于是直接完成 `unbind` 并把 bot 置为 `stopped`。
  3. 几毫秒后 `verifyTakeover` 返回 `ok`，`sendToTakeover` 接着执行步骤 3–5，向**已经放开并交还给用户的终端**调用了 `hc.send`！
  4. 另外，当 `rt.inflightSend` 正常结束、与 `stopBot` 同时恢复时，现有 `deliverOne` L879 / `sendApprovalNote` L647 会在 `stopBot` 刚 `markStopped` 清空 `lastSend` 之后，又把旧的 `occ` 写回 `bot.json` 的 `lastSend`。
- **后果**：放开已完成却仍有文字注入用户终端；`lastSend` 脏写回磁盘。
- **建议**：
  1. 进入 `sendToTakeover` 时，在 `await verifyTakeover` **之前同步登记** `rt.inflightSend`（覆盖整个 verify + send 过程），且在 `await verifyTakeover` 返回之后、真正调 `hc.send` 之前，**再次同步复查** `binding.state` 与 `gen` 未变（已进入 `releasing` 则直接中止不发）。
  2. `hc.send` 返回后，只有在 `rt.phase === 'running' && rt.occ === occ` 时才写回 `persistLastSend`。

---

### P1（高风险：规范自相矛盾、并发竞态、状态机漏洞）

#### 3. 12.3 `unbind` 与 12.6 `labels` 事件处理顺序直接矛盾，且 `unbind` 缺少终端级互斥

- **位置**：`docs/design.md` 12.3（L1108–1112）、12.6「`labels` 事件」（L1183）。
- **场景**：
  1. 12.3 L1108–1109：`unbind` 的顺序是「摘标签 → 条件删绑定文件 → **最后删记录**（任一步失败改 `cleanup`）」。
  2. 12.6 L1183 却写：「**Crew 自己摘标签时先删记录**，所以收到的事件找不到记录，直接忽略。」
     - 若按 12.6 先删记录，摘标或删文件失败/崩溃就丢失 `cleanup` 记录，无法恢复；
     - 若按 12.3 后删记录，摘标触发的 `labels` 事件仍能找到记录，会重复触发「终端的 Crew 标签被移除，已放开」的 notice。
  3. `unbind` 需先 `hc.get` 核对 `crew.gen === binding.gen` 再 `hc.label` 摘标；如果旧记录已进入 `cleanup`（释放了 `terminalOwner`），重连后 `reconcile` 跑旧记录 `unbind` 与新的接管之间若无终端级互斥，存在 `get`→`label` 交错风险。
- **后果**：实现者二选一必然踩坑（要么丢崩溃恢复，要么重复误报放开）；并发摘标与新接管可能交错。
- **建议**：
  1. 统一按 12.3 顺序（先改 `releasing`/`cleanup`，摘标 + 删绑定文件全部成功后最后删记录）。
  2. 12.6 `labels` 事件处理改为：**仅当记录处于 `binding` 或 `ready` 状态时**才视为外部手动摘标并触发放开；处于 `releasing` / `cleanup` 时直接忽略。
  3. 增加按规范终端地址的 `terminalLocks: KeyedMutex`，串行化同一终端的接管打标写绑定与 `unbind`（get + 校验 `crew.gen` + 摘标 + 条件删文件）。

---

#### 4. 12.8 同步校验包含异步 `await`，缺「零 `await` 同步提交段」且 `gen` 分配时机与 12.3 矛盾

- **位置**：`docs/design.md` 12.3（L1111）、12.8「同步校验」与「后台执行步骤 1」（L1201–1208）。
- **场景**：
  1. 12.3 L1111 写 `terminalOwner` 存 `{botId, gen}` 并在同步校验里登记，但 12.8 步骤 1（L1207）才在后台队列里「分配新 `gen`、写 `takeovers.json`」——返回 201/202 时还没有 `gen`，也没有落盘记录。
  2. 12.8 同步校验里包含 `await hc.get` 和 `await readFile(manager.json)`（最长 5 秒）。在这段异步等待期间：
     - 两个并发请求接管同一终端 `t8`，或用同一个新建 `id`，或对同一个 `stopped` bot 并发换到 `t8` 和 `t9`，或接管同时并发 `DELETE` 该 bot，都会在 `await` 前同时通过初检。
     - 若 `await` 返回后不在同一个无 `await` 同步块里复查并原子提交，依然会产生双 owner、一个 bot 两条活跃记录、或覆盖已删 bot。
- **后果**：并发请求绕过终端锁或破坏「一个 bot 最多一条非 `cleanup` 记录」的不变式。
- **建议**：
  - 明确规定：所有异步检查（`hc.get`、ibot `manager.json`）结束后，进入**零 `await` 同步提交段**：一次性复查 `terminalOwner` 空闲 + （新建时 `id` 不存在且未删；换终端/重接管时 bot 仍在、`stopped`、无活跃绑定、无活跃转发回合）→ 同步分配 `gen` → 登记 `terminalOwner` → 置 `rt.phase = 'starting'` → 随后持久化 `takeovers.json`（`state: 'binding'`）和 `bot.json`（落盘失败则回滚 `terminalOwner` 与 `rt.phase`）→ 再入队后台握手并返回 201/202。

---

#### 5. 握手步骤 4 未预留 `Occupancy`、未复查 `idle/done`、且漏了 `unknown` 发送结果的处理

- **位置**：`docs/design.md` 12.6（L1170–1175）、12.8 步骤 4–6（L1210–1216）。
- **场景**：
  1. **漏建占用**：12.8 步骤 5 写「不要求回到 idle：hello 到了即成功，之后照常按占用规则等这次执行结束再投下一条」。但步骤 4 只写了「发送前记下 `turnBefore = rt.turn`」，没有调用 `occupy(id, rt, terminal, turnBefore)` 和 `persistLastSend`（现有 `doStart` 不建 `occ`）。若不建 `occ`，`crew hello` 经 `/bot/notify` 秒到并进入步骤 6 调 `kick(id)` 时，只要状态在工具调用间隙瞬时为 `idle`/`null`，`canLease` 看到 `rt.occ === null` 就会在握手回合还没结束时立刻把下一条 DM/群回合塞进去。
  2. **步骤 4 未复查空闲**：同步校验通过到步骤 4 之间过了装脚本、建目录、写绑定文件，用户可能已开始在终端里让 Agent 干活（`working`）。`verifyTakeover` 不查 `status`，步骤 4 会直接把 `<crew-brief>` 塞进正在 `working` 的会话。
  3. **缺 `unknown` 分支**：12.6 表格只写了 `exited` 和 `transient`/明确失败重试，没写 `sendToTakeover` 返回 `unknown`（RPC 断线/90s 超时）时「接管说明」怎么办——若按错误重试，会往用户终端反复重发 `<crew-brief>`。
- **后果**：握手刚完成就撞车投递；打断用户正在进行的终端任务；超时重发垃圾说明。
- **建议**：
  1. 步骤 4 发送前确认 `status` 为 `idle`/`done`（若 `working`/`blocked` 则等待到空闲或 3 分钟超时），随后调用 `occupy(id, rt, terminal, turnBefore)` + `persistLastSend` 再经 `sendToTakeover` 发送（明确失败则释放 `occ` 并重试）。
  2. 明确 `sendToTakeover` 返回 `unknown` 时**不重发**接管说明，继续等待 `hello` 直到 3 分钟截止。

---

#### 6. 放开等待 `rt.inflightSend`（最长 90 秒）会阻塞 HTTP，且契约缺少 `'releasing'` 状态

- **位置**：`docs/design.md` 12.9（L1225、L1227）、12.11（L1264）、12.13（L1296）；`packages/server/src/core/crew.ts` `stopBot`（L349–359）、`deleteBot`（L373–401）；`packages/shared/src/models.ts` `BotState`（L24）。
- **场景**：
  - 现有 `stopBot` 和 `deleteBot` 都会 `await this.lifecycle.run(...)` 再返回 HTTP 202/204。按 12.9 等 `rt.inflightSend` 最多 90 秒，会导致 HTTP 请求长时间挂起甚至被浏览器/代理超时断开。
  - 12.9 L1225 和 12.13 L1296 要求界面显示「放开中」，但 12.11 未在 `BotState` 中新增 `'releasing'`（也没在 `Bot` 加字段），前端没有状态来源（尤其在刷新页面或其他设备上查看时）。
- **后果**：点「放开」/「删除」HTTP 超时，界面无法按规格展示「放开中」。
- **建议**：
  - `BotState` 增加 `'releasing'`（或在 `Bot` 增加 `releasing?: boolean`）。`stopBot` 对接管 bot 同步把记录置为 `releasing`、发射 `bot.upsert` 后**立即返回 202**，在后台 `lifecycle.run` 里等 `rt.inflightSend` + `unbind` 完成并再发射 `stopped`（重复点击「放开」幂等返回 202）。
  - 明确 `deleteBot` 的行为：要么同步等待（需说明前端删除按钮超时/loading 预期），要么先标记 `releasing` 并归档删除、由后台 `cleanup` 任务等 `rt.inflightSend` 结束后完成 `unbind` 与 `cleanupRemote`。

---

#### 7. 12.5 候选表第 1–3 行有三处逻辑缺陷：`status === null` 仍是死代码、`error` 状态前后矛盾、登录 shell `-zsh`/`-bash` 会被误拒

- **位置**：`docs/design.md` 12.5 表格（L1135–1137）、12.8（L1202）。
- **场景**：
  1. **死代码**：第 1 行要求「`status.app` 是 `claude-code` / `codex`」，不满足则「不列」。当 `status` 为 `null` 时 `status.app` 不存在，第 1 行已直接剔除，永远走不到第 2 行的「hidden：没有上报状态，空闲后再接管」。
  2. **`error` 前后矛盾**：第 2 行只排除了 `null` / `working` / `blocked`，所以 `status.state === 'error'` 会进 `candidates`；但 12.8 L1202 同步校验要求「状态必须 idle / done（否则 409 `BOT_BUSY`）」，用户选了必报 409。
  3. **登录 shell 被误拒**：macOS / Linux 上登录 shell 的 `argv[0]` 经常带前导 `-`（`-zsh`、`-bash`、`-sh`）。第 3 行若直接比对 `basename(argv[0])` 等于 `sh`/`bash`/`zsh`/`dash`，会把正常用户的登录 shell 全拒进 `hidden`（「终端的 shell 是 -zsh，暂不支持」）。
- **后果**：无状态 Agent 仍神秘消失；`error` 终端可见不可接；大量真实登录终端被误判为不支持的 shell。
- **建议**：
  1. 第 1 行改为凭前台 `argv` 识别 Agent（`status?.app` 非空时要求与之一致）；第 2 行改为要求 `status?.state === 'idle' || status?.state === 'done'`（其余 `null`/`working`/`blocked`/`error` 均进 `hidden` 并标具体原因）。
  2. 第 3 行比对根进程时先去掉 `basename(argv[0])` 的前导 `-`（`.replace(/^-/, '')`）。

---

#### 8. `approvals.resolve` 在 `verifyTakeover` 返回 `transient` 时误作废卡片，与 4.5 冲突

- **位置**：`docs/design.md` 12.6（L1177）、4.5；`packages/server/src/core/approvals.ts` `resolve`（L253–262）。
- **场景**：
  - 12.6 L1177 写：「审批按键（`approvals.resolve`）前也做 `verifyTakeover`：不是 `ok` 就把卡片置 `expired`，不按键。」
  - 当远程机器短暂断线或 `hc` 超时，`verifyTakeover` 返回 `transient`。按字面实现会把卡片直接作废（`expired`），违背 `approvals.ts` L253「断线、超时：退回 `pending`，返回 `MACHINE_OFFLINE`/`HERDR_UNAVAILABLE`，让用户稍后再试」的契约。
- **后果**：网络闪断导致审批卡片被永久作废，用户无法继续批准。
- **建议**：
  - 改为：仅 `verifyTakeover` 返回 `exited` 时把卡片置 `expired`；返回 `transient` 时退回 `pending` 并返回 `MACHINE_OFFLINE` / `HERDR_UNAVAILABLE`。

---

#### 9. `POST /api/bots/:id/start`「重新接管」缺旧 `pid` 持久化与确认错误码契约，且跨 Agent 切换体验割裂

- **位置**：`docs/design.md` 12.3（L1109）、12.9（L1226）、12.11（L1264–1267）。
- **场景**：
  1. 放开时 `unbind` 删除了 `takeovers.json` 中的记录，原 `pid` 随之丢失；而 `StoredBot` 未定义 `lastTakeoverPid`，下次点「重新接管」时服务端无法判断「前台还是同一个进程（pid 相同）」。
  2. 现有 `POST /api/bots/:id/start` 无请求体；12.9 新增「前台换成了新进程时要求请求带 `confirmNotControlled`」，但 12.11 未定义请求体 schema，也未定义触发前端弹确认框的错误码（以及原终端正忙时应返回 `409 BOT_BUSY` 而非 `TAKEOVER_UNAVAILABLE`）。
  3. 若用户在原终端里退掉 `claude` 换开了 `codex` 或换了 `cwd`，走 `POST /start` 弹一个简单确认看不到新终端的 `agent`/`cwd`/`permissionGuess` 变化。
- **后果**：前后端对重新接管的 400/409 分支理解不一致；原 `pid` 无处读取。
- **建议**：
  - **推荐简化**：在 `StoredBot` 存 `lastTakeoverPid?: number | null`；`POST /api/bots/:id/start` 仅在「原终端仍在 + 同 `pid` + 满足 12.5」时直接重握手（原终端同 `pid` 但 `working`/`blocked` → `409 BOT_BUSY`）；一旦原终端没了、被别人接管、或 **`pid` 换成了新进程**，统一返回 `409 TAKEOVER_UNAVAILABLE`，由界面打开候选列表让用户重新选中并勾选 `confirmNotControlled`（既省掉一套额外确认弹窗和错误码，又能让用户清楚看到新会话的 `agent`/`cwd`/`permissionGuess`）。若坚持在 `/start` 支持新 `pid`，则须在 12.11 补全请求体 schema、`TAKEOVER_CONFIRM_REQUIRED` 错误码及元信息更新规则。

---

#### 10. 存量 `crew.own=1` 兼容补标遗漏离线远程机与 `finished` 存量终端

- **位置**：`docs/design.md` 12.2（L1081–1082）；`packages/server/src/core/crew.ts` `doStart`（L682–693）、`reconcile`（L1652–1697）。
- **场景**：
  1. 12.2 写「启动对账时，满足……的**活终端**补打 `crew.own=1`」。若升级重启时 `agent103` 暂时离线，之后 `cameBack` 重连才对账，只在启动时补标会漏掉 `agent103` 上的存量 bot。
  2. 升级前已经 `stopped` 的存量 `origin: 'crew'` bot，其终端处于 `finished` 状态（不在「活终端」范围），下次 `doStart` 调 `killOwnTerminal` 清旧终端时会因无 `crew.own=1` 而拒绝 `rm`，遗留僵尸记录。
  3. 根进程 `argv[0]` 可能是绝对路径，应比对 `basename(argv[0])`。
- **后果**：升级后远程存量 bot 无法停止/删除，或旧 `finished` 终端永不清理。
- **建议**：
  - 兼容补标放在 `reconcile` 入口（启动对账与 `cameBack` 对账都跑，且在任何 `killOwnTerminal` 之前执行），对满足全部 5 条约束（`origin === 'crew'`、`address === b.terminal`、`name === 'crew-' + id`、`crew.bot === id`、无 `crew.takeover`、`basename(argv[0])` 为 `claude`/`codex`）的 `live` 和 `finished` 存量终端都补打 `crew.own=1`。

---

### P2（边界细节与实现指引补齐）

#### 11. `takeovers.json` 删空后重启 `gen` 可能归零复用；Agent 退出路径漏清 `briefedTerminal` / `tokenHash`

- **位置**：`docs/design.md` 12.3（L1095）、12.6（L1180）。
- **场景**：
  1. 所有绑定清理完毕后 `takeovers.json` 为空，Server 重启若从 1 重新分配 `gen`，可能与离线机或孤儿终端上残留的 `gen=1` 冲突。
  2. 12.6 L1180（Agent 退出）漏写了把 `briefedTerminal = null` 和 `tokenHash = null`（12.9 放开写了）。
- **后果**：极少数场景下新旧代次撞号；Agent 退出后旧 token 未立即作废。
- **建议**：
  - `takeovers.json` 存 `{ nextGen: number, bindings: TakeoverBinding[] }`（启动时 `nextGen = Math.max(saved, maxGen + 1)`），保证跨重启严格单调不复用；12.6 L1180 补上 `briefedTerminal = null`、`tokenHash = null`。

---

#### 12. `outbox` `type: hello` 协议、`writeSecretAtomic` 防 `ps` 泄密与 `FakeHerdr` 保护行兼容

- **位置**：`docs/design.md` 12.4（L1117）、12.8（L1213）、12.11（L1271–1273）；`packages/server/src/core/outbox.ts`（L19、L54–55）；`packages/server/src/herdr/fake.ts`（L298–300）。
- **场景**：
  1. `outbox.ts` 目前要求所有文件必须有 `chat:` 头，且 `KNOWN` 不含 `gen`；需明确 `type: hello` 允许省略 `chat:`（或固定写 `dm-<bot>`）、非 `hello` 禁止带 `gen:`；`crew.sh` 执行 `crew hello <nonce>` 时应校验身份来自绑定文件（有 `gen`）且 `nonce` 合法（`^[A-Za-z0-9_-]{1,64}$`）；迟到/过期的 `hello` 移到 `rejected/` 时不要发令人困惑的「bot 的一条消息无法读取」notice。
  2. `RealMachineOps.writeSecretAtomic` 禁止通过 `machine.exec` 的命令行参数传 `botToken`（会出现在 `ps`），应先用 `sh` 检查非软链目录 + `mktemp` + `chmod 600`，再经 `hc.writeFile` 写入（走 RPC 且保留 `0600`），最后 `mv -f`。
  3. `FakeHerdr` 的 `^<crew-turn` / `^<crew-message` / `^<crew-relay` 正则锚定行首，需先剥离第一行 `: <<'CREW-...'` 保护行再匹配。
- **后果**：实现踩坑或 token 在执行机短暂暴露于 `ps`。
- **建议**：在 12.4 / 12.8 / 12.11 补上上述一句话约束。

---

#### 13. 孤儿 `crew.takeover=1` 终端清理可同步条件删绑定文件，且需避让 `terminalOwner`

- **位置**：`docs/design.md` 12.9（L1237–1238）。
- **场景**：12.9 L1237 说快照里带 `crew.takeover=1` 但无记录的终端「不知道 gen 所以留着绑定文件」并无条件摘标签。实际上 `t.labels['crew.bot']` 和 `t.labels['crew.gen']` 就在终端对象上；且若不先检查 `!terminalOwner.has(t.address)`，过期快照可能误摘刚登记锁但尚未落盘的新接管标签。
- **后果**：白白遗留孤儿绑定文件，或极端并发下误摘新接管标签。
- **建议**：先确认 `!terminalOwner.has(t.address)`，再摘标签并利用终端自身携带的 `crew.bot` + `crew.gen` 调一次 `removeIfBound` 顺手清掉绑定文件。

---

#### 14. 契约细节补齐：`HiddenTerminal.machine`、`TakeoverCandidate.state` 与 Claude 版本软链路径

- **位置**：`docs/design.md` 12.5（L1135、L1150–1151）、12.11（L1264–1267）。
- **场景**：`HiddenTerminal.machine` 未写明同 `TakeoverCandidate` 为 `string | null`；`TakeoverCandidate.state` 未写明类型为 `'idle' | 'done'`；本机 `claude` 实际软链指向 `~/.local/share/claude/versions/<semver>`，若某环境 `argv[0]` 展开成版本路径，仅看 `basename(argv[0]) === 'claude'` 可能漏认（可结合 `foreground.name === 'claude'` 或路径含 `/claude/versions/`）。
- **后果**：前后端字段类型对齐成本高，特定安装方式漏识别。
- **建议**：在 12.5 / 12.11 补齐上述类型与路径判断。

---

结论：改完再开工。

## 第二稿：codex

本轮仅做静态评审，未修改仓库文件，也未操作运行中的终端。下面的“已解决”指第二稿已明确给出处理规则，不代表实现已经验证。

A 表示第一轮 agy 编号，C 表示第一轮 codex 编号。

**1. 第一轮问题核对表**

| 第一轮问题 | 判定 | 第二稿覆盖情况／仍缺内容 |
|---|---|---|
| A1、C3：发送存在 3–60 秒窗口及在途风险 | 部分解决 | 承认等待窗口，引入保护行、在途发送等待；但根 shell 不能证明消息最终落入的 shell，Promise 结束也不能证明底座发送已结束。见新问题 1、2。 |
| A2、C1：解绑后删除、标签丢失导致误杀 | 部分解决 | `crew.own` 正向证明及读取失败不杀，解决了主要路径；候选列表却未排除 `crew.own=1`，仍可能把可被 kill 的终端接管进来。见问题 8。 |
| A3、C2：双 bot 抢终端、旧 bot 截获事件 | 部分解决 | 终端占坑和事件路由改造已明确；但占坑的 gen 分配时机、同 bot 并发请求、cleanup 与新绑定间的互斥仍不完整。见问题 3。 |
| A4、C6：同地址的新 Agent 被静默接回 | 部分解决 | pid 校验解决一般退出重开；未定义 core／机器重启后的地址、PID 复用识别。见问题 9。 |
| A5：接管、停止、删除、对账并发 | 部分解决 | 明确后台中止自行清理、starting 特判；但对账会无条件清理 `binding`，且“finally 解绑”未限定失败路径。见问题 4。 |
| A6：running、finished、多终端、旧机器残留及本机清理 | 部分解决 | 独立绑定记录、running 校验、cleanup 遍历、本机删除清理均有覆盖；无记录标签的清扫仍可能与新接管竞争，过滤快照也不足以判断终端消失。见问题 4、5。 |
| A7、C4：release 消息危险、阻塞且唤醒 Agent | 已解决 | 明确取消告别消息；放开等待已有发送，界面显示进度。等待的完成语义另见问题 2。 |
| A8、C8：working 时 DM 仍会投递 | 已解决 | 接管 bot 的 DM 明确改走 `canLease` 准入。 |
| A9：绑定文件权限、条件删除及短地址复用 | 部分解决 | 新增私密原子写入、精确 bot/gen 匹配；条件检查与删除未要求和新写入互斥，短地址复用也未完全覆盖。见问题 3、9。 |
| A10、C10：旧环境身份覆盖接管身份 | 部分解决 | 接管期间改为文件优先，且 URL/token 不混用；放开后文件消失，又会回退旧环境身份，与“不在 Crew 里”的承诺冲突。见问题 6。 |
| A11：未接回时漏拉取、漏转发收尾 | 已解决 | 明确非接回分支及 Agent 退出调用 `pull`、`resumeRelay`。 |
| A12、C5：旧握手凭证、token、wantRunning 残留 | 部分解决 | 正常放开及新接管清旧凭证已写明，ready 按 gen 区分；自动退出、恢复 releasing 的字段清理和多文件提交顺序仍不统一。见问题 4、9。 |
| A13、C9：跨机换终端、旧回合收尾与元信息 | 已解决 | 首版明确仅限同机、无未收尾转发回合，并更新 agent/cwd/permissionMode 与 whoami。 |
| A14、C7：ibot 检测 fail-open、配置被写丢 | 已解决 | 明确失败关闭、配置保留、机器键及短地址规范化；未知控制者要求用户明确确认。 |
| A15：审批按键、临时失败和各发送方结果 | 部分解决 | 三态校验及调用方结果表已补；归属只核对 `crew.gen`，未核对事件订阅标签，审批按键也未纳入放开的在途操作。见问题 2、5。 |
| A16：status null 导致候选消失、握手误判 | 部分解决 | hello 握手消除了 turn/status 完成判定问题；但候选第一条先依赖 `status.app`，null 仍直接“不列”，到不了下一条 hidden 原因。 |
| A17：文件解析、CR、末尾换行、curl 参数 | 已解决 | 已明确逐行解析、参数展开、字段校验及 curl `--`。 |
| A18：API、错误码、地址及候选类型 | 部分解决 | 主要字段、错误码及地址规范化已补；候选 `state` 含义／枚举未定，旧 start API 如何携带确认也不清楚；适配接口遗漏 send 的 `if` 参数。 |
| A19.1：二进制识别、permissionGuess | 部分解决 | 补了 node 包装和部分等号写法；版本号形式 argv 仍无法识别，Codex 的“无审批”与“无限制沙箱”被混为 bypass。见问题 10。 |
| A19.2–3：提示词矛盾、whoami 更新时机 | 已解决 | 终端用户与 Crew 回复规则已区分；握手成功后刷新 whoami。 |
| A19.4：自身摘标签触发重复放开 | 未解决 | 声称“先删记录”，但 `unbind` 定义是最后删记录，两处直接矛盾。见问题 4。 |
| A19.5–6：FakeHerdr 身份读取、放开后的 screen | 已解决 | 明确模拟绑定文件解析，screen 仅 ready 可用。 |
| C11：已有 Codex 不一定能执行 crew | 已解决 | hello 要求真实写入并拉取，失败不 ready，并提供沙箱提示；界面对“一次审批即可”的表述仍需收敛，见问题 10。 |
| C12：适配层及不依赖标签的恢复清扫 | 部分解决 | app、foreground、labels、绑定记录均已补；恢复清扫的并发和残留文件准入仍有缺口。见问题 4–6。 |

**2. 第二稿的问题，按严重程度排序**

**1. [P1，安全阻塞] 保护行的适用性检查没有覆盖实际接收消息的 shell。**

- **位置：**[12.2](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1084)、[12.5](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1137)。
- **场景：**根进程是 zsh，用户在其中进入 fish，再启动 Claude。候选检查看到“根 zsh＋前台 Claude”会通过；Claude 在发送等待期间退出后，接收文字的是 fish。类似地，根进程和 Agent 之间还可能有其他解释器。
- **后果：**对 sh/bash/zsh/dash 的验证不能推出这条进程链安全；“最多停在 heredoc 提示符”的保证不成立。
- **建议：**校验 Agent 退出后实际返回的直接父级及进程链；不能确认是已验证的交互 shell 就拒绝。保护行需通过真实 `terminal.send` 链路验证，包括退出竞态、括号粘贴和多条消息连续落入 shell，不能仅验证 shell 文本语法。

**2. [P1] 等 `inflightSend` 结束，不等于底座已排空；发送登记本身也存在窗口。**

- **位置：**[12.6](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1159)、[12.9](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1225)。
- **场景：**
  - send 已交给 hc，RPC 随后断线，Promise 立即 reject；底座是否继续等待并粘贴没有确认。
  - 发送通过 state 检查后等待 `verifyTakeover`；此时放开进入 releasing，尚无 `inflightSend`，随后旧发送继续调用 hc。
  - 审批按键已开始，放开只等文字发送，不等按键操作。
- **后果：**放开完成、甚至新绑定建立后，旧文字或按键仍可能落入终端。现有 [RpcConn](/Users/zhengxiwan/ide-workspace/icrew/packages/server/src/herdr/real.ts:90) 的断线／超时处理只拒绝客户端 Promise，没有取消或排空确认。
- **建议：**在任何 await 前同步登记操作并关闭准入，校验返回后再次核对 state/gen；放开排空文字、按键等全部终端写操作。区分“确定结束”和“结果未知”，未知时保留终端占坑；需要底座确认取消／完成，不能把 90 秒客户端超时写成实际发送的完成上界。

**3. [P1] 终端占坑尚未成为覆盖认领、写入和清理的互斥协议。**

- **位置：**[12.3–12.4](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1106)、[12.8](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1201)。
- **场景：**旧 cleanup 读取标签／文件，确认 gen=A；新接管随后写入 gen=B；旧 cleanup 再摘标签或删除文件。单次 label RPC、原子 mv 都不能使“比较后修改”原子化。cleanup 又明确不占 `terminalOwner`。
- **后果：**旧清理仍能删掉新绑定。另有两个未定点：同步占坑需要 gen，但 gen 到后台才分配；同 bot 同时请求两个不同终端，也不受终端间的互斥约束。
- **建议：**区分 owner 占坑和每终端操作互斥。所有认领、条件摘标、文件写删、对账清扫共用后者；请求阶段同时原子预留 bot 和终端、分配 gen。写清重复请求、失败释放和锁顺序，避免死锁。

**4. [P1] 对账、解绑和握手之间的状态转换存在直接冲突。**

- **位置：**[unbind](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1108)、[labels 事件](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1183)、[后台流程](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1205)、[对账](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1230)。
- **场景：**
  - 正常握手期间事件重连，对账遇见 `binding` 就解绑；这不等同于“握手中 Server 重启”。
  - 对账取得旧快照后，新接管写了标签；无对应记录清扫若使用旧判断，会无条件摘新标签。
  - 自身解绑先摘标签、最后删记录，labels 事件却依赖“记录已先删除”来忽略。
  - “finally 对本次记录 unbind”按字面也包含成功路径。
- **后果：**正常握手被随机取消、重复放开，或新绑定被旧对账清掉。
- **建议：**区分本进程仍有活动任务的 binding 与启动恢复的遗留 binding；对账变更走同一互斥并重读当前记录。自身 labels 事件按 releasing／操作标识忽略。明确只有失败／取消才 finally 解绑，并让自动退出、恢复 releasing 与用户放开共用完整收尾流程。

**5. [P1] 只核对 gen 会漏掉事件订阅失效，并误用过滤快照判断退出。**

- **位置：**[verifyTakeover](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1160)、[对账 ready 分支](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1235)，结合 8.5 的 `crew=1` 过滤订阅。
- **场景：**用户仅摘 `crew`，保留 `crew.gen`。当前 verify 仍返回 ok，但该终端后续 working/turn/foreground 事件可能收不到；重连快照也不包含它。
- **后果：**缓存 idle 时可能向实际 working 的 Agent 投递；或因过滤快照缺失而误判退出。摘掉／改掉 `crew.bot` 也没有被完整校验。
- **建议：**统一核对 `crew=1`、`crew.bot`、`crew.takeover`、`crew.gen` 和 pid/app。绑定终端在过滤快照中缺失时，使用 get 或不带标签的 list 确认；保留 transient 与 exited 的区别。

**6. [P1] “残留绑定写出的 outbox 会被拒绝”没有协议支持。**

- **位置：**[12.4 身份回退](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1120)、[12.9 残留处理](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1237)。
- **场景：**bot 已放开但仍存在，绑定文件因故残留；CLI 继续写它的 outbox。普通 say/message 没有绑定 gen，现有 [ingest](/Users/zhengxiwan/ide-workspace/icrew/packages/server/src/core/crew.ts:1219) 也不以 ready/tokenHash 为准拒收。token 失效只阻止 notify，不阻止文件被拉取。文件成功删除时，继承过 `CREW_BOT=old` 的终端又会回退到 old 身份。
- **后果：**放开后的终端仍可正常发言，或突然改用另一个 bot 身份；删除 outbox 目录也不能阻止 CLI 重建目录。
- **建议：**为接管模式普通 outbox 定义 gen 与接收边界，并区分“释放前待拉取”与“释放后新写入”。环境模式也要有可验证来源，不能仅因文件不存在就接受任意旧环境身份。

**7. [P1] 同机换终端仍共享 bot 级文件，gen 尚未隔离旧会话。**

- **位置：**[12.8 换终端限制](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1198)、12.4、11.4。
- **场景：**旧终端放开后执行尚未结束，新终端接管同一 bot；旧 CLI 已读入身份，或旧绑定文件暂未清掉。两者仍共用 `outbox/<bot>`、`turn/<bot>`、`whoami/<bot>`。
- **后果：**旧执行可能读取新转发／群回合标记，把输出归入新回合；限制同机和“无未收尾转发”不能覆盖用户直接发起的旧执行。
- **建议：**把绑定 gen 贯穿 CLI 普通消息、回合标记和接收校验，或明确旧绑定未完成收尾时禁止重新接管／换终端。不能只给 hello 加 gen。

**8. [P1] `crew.own=1` 没有从接管候选中排除。**

- **位置：**[12.2](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1079)、[12.5](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1138)。
- **场景：**Crew 自建终端的 `crew.bot` 被手工摘掉，但 `crew.own=1` 留着。它可以通过候选检查，接管又不会清掉 own。
- **后果：**“接管终端永远没有 own”不成立；旧 Crew bot 的停止／删除路径仍可能 kill 这个正在被接管的终端。
- **建议：**明确禁止接管任何带 own 的终端，且候选检查排除仍被普通 bot 活跃持有的地址。兼容补标也必须排除接管记录／占坑，不能仅检查 takeover 标签。

**9. [P1] gen、实例身份及 ready 的持久化提交缺少恢复契约。**

- **位置：**[绑定结构](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1093)、[握手提交](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1215)、[恢复接回](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1235)。
- **场景：**记录清空后 Server 重启，“全局单调 gen”没有持久高水位；core／机器重启可能复用短地址和 PID。另有 ready 已写、bot.json 的凭证／能力字段尚未写完便崩溃的窗口。
- **后果：**旧 gen 可能重复，或不完整绑定被直接 adopt；只比较 PID 无法证明是同一进程实例。
- **建议：**持久化 gen 高水位或使用不可复用的绑定 ID；明确终端／core 实例标识及进程启动身份，无法核实时要求重新确认。规定 ready 为哪个提交点，恢复时核对 bot 存在、wantRunning、绑定文件和对应完成凭证；列出跨文件崩溃窗口。

**10. [P2] 候选与权限展示仍有几处确定的契约问题。**

- **位置：**[12.5](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1135)、[12.11](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1262)、[12.13](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1295)。
- **场景：**status=null 在第一条直接被排除；Codex `-a never` 仍可能处于严格沙箱，`-s danger-full-access` 也不等于所有审批关闭；新版 HerdrClient 清单没有 send options。重新接管沿用 start API 时，确认参数来源也未定义。
- **后果：**候选继续神秘消失，权限风险提示失真，前后端与适配层各自补规则。
- **建议：**先识别前台 Agent，再把 null 状态放入 hidden；分开表示审批策略与沙箱范围，并用条件式文案描述 hello 审批。补齐 send options、候选 state 类型、重新接管请求体及确认要求。

可以保留第二稿的总体方向，但上述发送排空、互斥、恢复和身份代次问题应先形成一致的状态机，并补入对应的交错／崩溃测试场景。

改完再开工。
## 第三稿：agy

# Crew `docs/design.md` 第 12 节（第三稿）第三轮评审

> 评审范围：`docs/design.md` 第 12 节（第三稿），对照 `docs/reviews/p2b-takeover-spec-review.md` 第二轮意见（agy 14 条、codex 10 条）及相关代码。只报会导致错误行为的问题。

---

## 一、第二轮问题核对表（agy 14 条 + codex 10 条）

| 第二轮条目 | 主题 | 状态 | 说明（部分解决/未解决的缺口） |
|---|---|---|---|
| agy #1 + codex #4 | `reconcile` 误拆本进程 `binding`/`releasing`、解绑/握手/`labels` 状态冲突 | **部分解决** | 新增 `rt.takeoverTask`、`labels` 按 `releasing`/`cleanup` 忽略、只有失败/中止才走 `release`、自动退出与用户放开共用 `release`。但 12.10 在 `takeoverOps` 锁内调 `release()` 会触发非重入锁自死锁（见新问题 #1）。 |
| agy #2 + codex #2 | `sendToTakeover` 登记窗口、审批按键纳入、断线剩余风险、`lastSend` 脏写 | **已解决** | 12.6 改为在任何 `await` 前同步登记 `rt.inflight`、纳入审批按键、校验后二次同步核对、仅 `running` 且占用未变时写回 `lastSend`，并在 12.6/12.14 写明客户端超时的剩余风险。 |
| agy #3 + codex #3 | 终端互斥、`gen` 分配时机、同 bot 并发请求 | **部分解决** | 新增全局锁 `takeoverOps` 并在锁内同步提交与分配 `gen`；但 12.8 后台步骤 2「写 `tokenHash` 与绑定文件」未放进 `takeoverOps`，放开中止时仍可能把旧绑定文件写回或覆盖新绑定（见新问题 #3）。 |
| agy #4 | 12.8 零 `await` 同步提交段 | **已解决** | 12.8 明确拆成「锁外异步检查 → 进锁重读复查并同步提交，写盘失败回滚」。 |
| agy #5 | 握手步骤 3–4 预留占用、复查 `idle/done`、结果未知不重发 | **已解决** | 12.8 步骤 3 明确等 `idle`/`done`、`occupy` + `persistLastSend`、明确失败释放并重试、结果未知不重发。 |
| agy #6 | 放开 HTTP 提前返回与「放开中」契约 | **部分解决** | 12.9 `stop` 第 1 步即返回 202，12.12 新增 `Bot.takeover.state: 'releasing'`；但 `DELETE` 改为 202 后台删除未持久化「删除意图」，放开中途重启会让已删 bot 复活（见新问题 #4）。 |
| agy #7 + codex #10（前半） | 候选表 `status === null` 死代码、`error` 矛盾、登录 shell `-zsh` | **已解决** | 12.5 第 1 行改凭 `argv` 识别 Agent，第 2 行精确要求 `idle`/`done`，第 3 行去掉前导 `-` 并查 Agent 父进程。 |
| agy #8 | `approvals.resolve` 遇 `transient` 误作废卡片 | **已解决** | 12.6 表格明确 `transient` 退回 `pending` 并返回 `MACHINE_OFFLINE`/`HERDR_UNAVAILABLE`。 |
| agy #9 + codex #10（后半） | `start` 重新接管旧 `pid` 持久化与确认契约、Codex 权限拆分、`send` 的 `if` 参数 | **已解决** | 12.8 持久化 `StoredBot.lastTakeover`、同进程忙→`BOT_BUSY`、新进程→`TAKEOVER_UNAVAILABLE` 走换终端；12.5 拆出 `permission: { mode, note }`；12.12 补全 `send(address, text, {if?})`。 |
| agy #10 + codex #8 | `crew.own=1` 存量兼容补标（远程恢复 + `finished`）与候选排除 `crew.own` | **已解决** | 12.2 明确在 `reconcile` 入口覆盖 `live`/`finished`、排除接管记录；12.5 排除 `crew.own`。 |
| agy #11 + codex #9 | `nextGen` 持久高水位、`pidStart`、Agent 退出清空凭证、跨文件提交顺序 | **部分解决** | 持久化了 `nextGen` 和 `pidStart`，Agent 退出统一走 `release` 清空凭证；但 12.8 步骤 5 先写 `takeovers.json (ready)` 后写 `bot.json` 仍有跨文件崩溃窗口（见新问题 #5），且 12.10 `pidStart` 校验未区分 `ps` 临时失败与不匹配、未固定 `LC_ALL=C TZ=UTC`（见新问题 #7）。 |
| agy #12 | `type: hello` outbox 契约、`writeSecretAtomic` 防 `ps` 泄密、`FakeHerdr` 剥保护行 | **已解决** | 12.4、12.8、12.12 均已明确写出。 |
| agy #13 | 孤儿 `crew.takeover=1` 终端避让 `terminalOwner` 并顺手删绑定文件 | **已解决** | 12.10 L1286 已补齐。 |
| agy #14 | `HiddenTerminal.machine`、`TakeoverCandidate.state`、Claude 版本路径 | **已解决** | 12.5 补齐完整类型及 `/claude/versions/` 识别。 |
| codex #1 | 保护行查 Agent 父进程 + 真实 `terminal.send` 连发两条验证 | **已解决** | 12.1 已真机实测并发现第二条闭合 heredoc 问题，改为绑定级固定 `delimiter` + 剔除正文匹配行 + `ps` 查 Agent 直接父进程（注：拆行需覆盖 `\r`，见新问题 #8）。 |
| codex #5 | `verifyTakeover` 核对全部 4 个标签 + 过滤快照缺失用 `terminal.get` 确认 | **已解决** | 12.6 L1186 与 12.10 L1284 已补齐。 |
| codex #6 + codex #7 | 绑定模式全量 outbox 带 `gen`、放开后拒收与同机换终端隔离 | **部分解决** | 绑定模式所有 outbox 文件带 `gen` 并按 12.3 表校验，解决了绑定残留与换终端串线（注：`ingest` 需先去重再验 `gen`，见新问题 #6）；若用户原终端本就继承过旧的 `CREW_BOT=<某个普通 crew bot>`，放开删绑定文件后 `crew.sh` 仍会回退环境变量模式（12.4 L1141 已归入同用户信任边界，如确认接受可不再处理）。 |

---

## 二、第三稿的新问题与残留漏洞（按严重程度排序）

### P0（阻塞开工：必现死锁或状态机破坏）

#### 1. 12.10 对账在 `takeoverOps` 锁内调 `release()` 会触发非重入锁自死锁，且整循环持锁会因单台慢机卡死所有接管操作

- **位置**：`docs/design.md` 12.3（L1117–1118）、12.9（L1253）、12.10（L1275–1286）；`packages/server/src/util.ts` `KeyedMutex`（L133–145）。
- **场景**：
  1. `KeyedMutex` 是**非重入锁**。12.10 L1275 要求「在锁里遍历 `takeovers.json`」，随后在 `binding`（L1279）、`ready` 不符（L1282）、快照缺失确认已退（L1284）时「转入放开流程」——而 12.9 `release()` 第 1 步（L1253）也要进 `takeoverOps` 锁。只要重启后存在任一条需要放开的记录，直接**永久自死锁**，整个接管子系统卡死。
  2. 此外，在全局锁 `takeoverOps` 里串行遍历全部记录并执行跨机 `terminal.get`（15s）、`ps -o lstart=`（10s）、`unbind`（15s+10s），只要有一台远程机网络卡顿未判离线，就会把本机其他终端的「接管」「放开（本应立即返回 202）」全部阻塞数十秒。
- **后果**：重启恢复/异常放开直接死锁；单台慢机拖死全局接管与放开。
- **建议**：
  1. `reconcile` 不对整轮循环持全局锁：先在锁内只做内存快照，锁外执行只读探测（`terminal.get`、`ps -o lstart=`），再按单条记录进锁重读并变更状态；**绝不在持有 `takeoverOps` 时调用会再次申请 `takeoverOps` 的 `release()`**（锁内只做第 1 步状态迁移为 `releasing`，步骤 2–5 放锁后异步起任务）。

---

#### 2. 12.9 放开流程步骤 4–5 顺序有误：`resumeRelay` 在 `rt.phase` 仍是 `running` 时被调用会误判仍在运行，且步骤 5 提前删记录会拒收转发/群回合收尾拉取的消息

- **位置**：`docs/design.md` 12.9 步骤 1、4、5（L1253–1259）；`packages/server/src/core/crew.ts` `resumeRelay`（L1428–1446）、`runRelay`（L1400–1401）、`finishRelay`（L1405–1420）、`onStatus`（L1610）。
- **场景**：
  1. **步骤 4 时 `rt.phase` 仍是 `'running'`**：12.9 要到步骤 5（L1259）才把 bot 置 `stopped`。若重启恢复或运行中在步骤 4 调 `resumeRelay(id)`，`crew.ts` L1434 看到 `rt.phase === 'running' && rt.terminal === run.terminal` 会**重新建立占用**而不是收尾转发回合！
  2. **步骤 4 解除占用唤醒的 `flushOutbox` 与步骤 5 删记录竞态**：步骤 4 解除 `occ` 后，`runRelay`（L1400）唤醒进入 `finishRelay`、`RoomRunner` 唤醒进入 `phase: collecting`，两者都会异步调 `flushOutbox(id)`；若步骤 5 紧接着就删了 `releasing` 记录（或改 `cleanup`），此时 `finishRelay`/`RoomRunner` 拉到的该代次消息会被 12.4 的代次校验**全部拒收**。
  3. **`releasing` 期间漏停审批建卡**：步骤 1 到步骤 5 最长隔 90 秒，`rt.phase` 仍是 `'running'` 且步骤 1 未调 `approvals.dropBot(id)`；期间 `onStatus` 收到 `blocked` 仍会建出新的审批卡片并发 DM notice。
- **后果**：转发回合卡死或收尾消息被误拒；放开中仍弹新审批卡片。
- **建议**：
  1. 步骤 1 进锁时立即调 `approvals.dropBot(id)`，且 `onStatus` 遇到记录为 `releasing` 时不再建审批卡片、不再 `kick`。
  2. 步骤 4–5 调整顺序：**先**在 `releasing` 状态下跑完最后一次 `flushOutbox(id)`（把该代次消息全部落盘收完）→ **再**在步骤 5 进锁删记录/改 `cleanup`、移除 `terminalOwner`、调 `markStopped(id)`（将 `rt.phase` 置 `'stopped'` 并解除 `occ`，此时 outbox 已空，`RoomRunner` 和 `finishRelay` 唤醒后只需完成屏障与清标记即可）→ **最后**在 `rt.phase === 'stopped'` 状态下调 `resumeRelay(id)`。

---

### P1（高风险：并发残留、崩溃复活、跨文件不一致、误放开）

#### 3. 12.8 后台握手步骤 2「写 `tokenHash` 与写绑定文件」未放进 `takeoverOps` 锁，中止放开后可能把旧绑定写回磁盘甚至覆盖新绑定

- **位置**：`docs/design.md` 12.3（L1117）、12.8 后台握手步骤 1–2（L1236–1237）及失败分支（L1247）。
- **场景**：
  1. 12.3 L1117 明确规定「写删绑定文件全部在锁里做」，但 12.8 只把步骤 1 放进了锁，步骤 2 的 `tokenHash` 与 `writeSecretAtomic` 在锁外。
  2. 若步骤 2 的 `writeSecretAtomic` 正在远程机执行 `mv -f`，此时用户点「放开」：`release` 跑完 `unbind`（此时绑定文件还没落地，`removeIfBound` 直接成功）并删记录、清 `tokenHash`、释放 `terminalOwner`；几毫秒后步骤 2 的 `mv -f` 落地，**凭空留下孤儿绑定文件，甚至直接覆盖后来另一个 bot 刚写进同一终端的新绑定文件**，并把旧 `tokenHash` 脏写回 `bot.json`。
  3. 另外，12.8 L1247 写「被中止 → 转入放开流程」：若是因为用户点「放开」才触发的 `abort`，记录已是 `releasing` 且 `rt.takeoverTask === 'releasing'`，握手协程捕获 `abort` 后必须直接退出（不要再覆盖放开原因、不要重入放开流程，也不要在 `lifecycle` 队列里与 `release` 互等）。
- **后果**：中止握手后残留或覆盖绑定文件、恢复旧 token；握手与放开重入冲突。
- **建议**：
  - 步骤 1（`terminal.label`）和步骤 2 的 `tokenHash` 写入 + `writeSecretAtomic` 均须在 `takeoverOps` 锁内先复核 `binding?.state === 'binding' && binding.gen === myGen` 再执行（`installExecutable` / `ensureDir` 可留锁外）。
  - 明确 `release()` 步骤 2–5 独立于 `doTakeover` 运行；当记录已是 `releasing` 且 `rt.takeoverTask === 'releasing'` 时，再次调用 `release()` 为纯幂等 no-op。

---

#### 4. 接管 bot 的 `DELETE` 返回 202 后台删除：放开中途崩溃会让已删 bot 复活，且 90 秒内仍可被并发操作

- **位置**：`docs/design.md` 12.9「删除」（L1263–1264）、12.10（L1280）。
- **场景**：
  1. 用户删除接管 bot，`DELETE` 启动放开后立刻返回 202，此时 bot 仍在 `BotStore`、群成员和 DM 中，等待最多 90 秒 `rt.inflight` 结束后才执行 P1 删除。
  2. `TakeoverBinding` 里**没有**「放开后删除 bot」的持久化标记。若在这 90 秒内 Server 崩溃或重启，12.10 L1280 会把 `releasing` 收尾成 `stopped`，**已经返回 202 的被删 bot 直接复活**。
  3. 这 90 秒内如果用户再发消息、改资料、拉进群、或再次点删除，以及对已经 `stopped`（没有活跃绑定）的接管 bot 调 `DELETE` 该返回 204 还是 202，规格均未定义。
- **后果**：崩溃后已删 bot 复活；半删除态下并发请求行为混乱。
- **建议**：
  - **推荐更简单的方案**：`DELETE` 时**同步完成 P1 删除**（移出所有群、归档 DM、写入 `deletedBotIds`、删 `BotStore`、发 `bot.removed`/`chat.removed`、统一返回 **204**），只把原活跃绑定在 `takeovers.json` 里转为 `releasing`（并保留 `terminalOwner`），交给独立的后台任务等 `rt.inflight` 结束 → `unbind` → `cleanupRemote` → 删记录（失败改 `cleanup`）。这样既不阻塞 HTTP，重启后也不会复活，还完全消除了半删除态和 202/204 契约分叉。
  - 若坚持保留 202，则必须在 `TakeoverBinding` 持久化 `deleteAfterRelease: true`，并在 `releasing`+删除态拒绝变更、明确已停止 bot 的返回码。

---

#### 5. 12.8 步骤 5 先写 `takeovers.json (ready)` 后写 `bot.json`，跨文件崩溃后重启会 `adopt` 缺 `briefVersion` 的残缺 bot

- **位置**：`docs/design.md` 12.8 步骤 5（L1244）、12.10（L1282）。
- **场景**：
  - 12.8 步骤 5 在锁里先将 `takeovers.json` 改成 `ready`，再写 `bot.json` 的 `briefedTerminal`、`briefVersion`、`lastTakeover`。
  - 若写完 `takeovers.json` 后、写 `bot.json` 前崩溃：重启后 12.10 L1282 看到 `ready` 直接 `adopt()`，但 `bot.json` 里没有 `briefVersion`（导致 `roomsEnabled`、`relayEnabled` 均为 `false`）也没有 `lastTakeover`。
  - 同理，若 `ready` 记录对应的 bot 已不在 `BotStore`（异常状态），12.10 L1282 没做存在性检查就直接 `adopt`。
- **后果**：重启后接回一个功能残缺（不能进群、不能互发消息、不能重新接管）的 bot。
- **建议**：
  - 固定跨文件提交顺序：**先落盘 `bot.json`**（`briefedTerminal`、`briefVersion`、`lastTakeover`、`wantRunning: true`），**最后落盘 `takeovers.json`（`state: 'ready'`）**作为唯一提交点。前一步后崩溃 → 重启看到仍是 `binding`，走放开清干净；后一步后崩溃 → 两边已完全一致。
  - 12.10 `ready` 分支先确认 `this.bots.get(binding.botId)` 存在，不存在则转入 `unbind`/清理。

---

#### 6. 12.4 outbox 代次校验与去重顺序未定：删文件失败后重读会把已入库消息误拒并误报「未送达」

- **位置**：`docs/design.md` 12.4（L1137–1139）；`packages/server/src/core/crew.ts` `ingest`（L1192–1265）。
- **场景**：
  - `gen=5` 写出 `m1.msg`，Server 入库 fsync 成功，但 `rm` 失败（或崩溃未删）。随后 bot 被放开（记录删掉）或重新接管成 `gen=6`。
  - 下次拉取再次读到 `m1.msg`（带 `gen: 5`）。若先做 12.4 的代次检查再做 `(botId, botMsgId)` 去重，会把**已经送达入库的消息**移进 `rejected/` 并在 DM 发一条虚假的「放开之后写的消息没有送达」。
  - 同理，迟到的 `type: pass` 因代次被拒时也不应发「放开之后写的消息没有送达」的 notice。
- **后果**：产生误导用户的假报错，且已入库文件被挪进 `rejected/`。
- **建议**：
  - 明确 `ingest` 中先按 `(botId, botMsgId)` 去重（DM/群 `hasBotMsg` 与 `relays.hasReceipt`，已存在直接返回 `'done'` 静默删除），未入库的新文件再校验 `gen`；`type: pass`（与 `hello` 一样）因代次被拒时不发 DM notice。

---

#### 7. 12.10 启动对账核对 `pidStart` 时未区分 `ps` 临时失败，且 `ps -o lstart=` 受 locale / 时区影响

- **位置**：`docs/design.md` 12.3（L1101）、12.8（L1229）、12.10（L1282）。
- **场景**：
  1. 12.10 L1282 写：「启动时 `ps -o lstart=` 再核对 `pidStart`，一致才接回，**否则转入放开**。」若此时远程机器 `machine.exec` 短时超时或连接抖动（`transient` 错误），按字面会直接把正在正常工作的接管 bot 放开。
  2. `ps -o lstart=` 输出受 `LC_ALL` / `TZ` 影响且带尾部空格；不同环境变量（例如 launchd 与交互 shell 的 locale 不同）会导致同一进程前后两次输出字符串不一致而误判换了进程。
  3. macOS 上 `ps -A -o pid=,ppid=,comm=` 的 `comm` 是完整可执行路径，含空格（如 `/Applications/.../Foo Bar`），不能用空白 `split`。
- **后果**：远程抖动或 locale 差异导致健康接管 bot 被误放开；macOS 路径含空格导致进程表解析出错。
- **建议**：
  1. 统一用 `LC_ALL=C TZ=UTC ps -o lstart= -p "$1"` 并 trim；进程表按 `^\s*(\d+)\s+(\d+)\s+(.+)$` 解析。
  2. 12.10 核对 `pidStart` 时：`ps` 明确返回进程不存在或字符串不一致才放开；遇到 `unavailable`/`timeout`/`disconnected` 等临时错误时保持 `ready`、不放开，等下次对账重试。

---

### P2（边界安全加固）

#### 8. 12.6 保护行检查 `delimiter` 需按 `\r` 与 `\n` 拆行，防止 DM 原文含裸 `\r` 经 PTY 转成换行提前闭合 heredoc

- **位置**：`docs/design.md` 12.6 第 4 步（L1190）；`packages/server/src/core/prompts.ts` `wrapUserMessage`（L58–68）。
- **场景**：终端 PTY（`icrnl`）会把粘贴文本中的 `\r` 当成换行。`wrapUserMessage` 未转义用户正文里的裸 `\r`。若 12.6 只按 `\n` 拆行检查「等于 `delimiter` 的行」，含 `...\rCREW-<gen>-<hex>\r...` 的正文逃过检查后会在 PTY 里被拆成独立一行，提前闭合 heredoc。
- **后果**：极端情况下（用户正文中含 `\r` + 恰好拼出当次 delimiter）削弱保护行保证。
- **建议**：在 12.6 第 4 步先将正文中的 `\r\n` 与裸 `\r` 规范化为 `\n`（或按 `/\r\n|\r|\n/` 拆行），再对每行做 `trimEnd() === delimiter` 检查并加前导空格。

---

结论：改完再开工。

## 第三稿：codex

按第二轮新问题编号：A＝agy，C＝codex。以下仅评审规格及其与现有代码的交互；未修改仓库文件。

| 第二轮问题 | 第三稿判定 | 核对结果／仍缺内容 |
|---|---|---|
| A1：对账打断正常 binding／releasing | 已解决 | 用 `rt.takeoverTask` 区分本进程任务与重启遗留记录。 |
| A2：verify 与 inflight 登记窗口、lastSend 脏写 | 部分解决 | 登记前移、发送后二次校验已补；二次校验取消发送时，调用方如何恢复 delivery／占用仍未定义。 |
| A3：自身 labels 事件、解绑与新认领竞争 | 已解决 | releasing／cleanup 忽略事件；认领、条件清理共用锁。 |
| A4：异步校验与同步提交、gen 分配时机 | 部分解决 | 并发认领规则已统一；两个文件部分落盘后的失败恢复仍不完整。 |
| A5：握手占用、空闲复查、unknown | 部分解决 | 三项均已补；但状态表禁止 binding 期间审批按键，实际握手会卡住。 |
| A6：放开阻塞 HTTP、releasing 展示 | 已解决 | 明确提前返回 202，增加 `Bot.takeover.state`。 |
| A7：null／error／登录 shell 候选判断 | 已解决 | 判断顺序、空闲条件和前导 `-` 处理均已明确。 |
| A8：审批 transient 不应 expired | 已解决 | 明确退回 pending。 |
| A9：重新接管的历史 PID、确认与错误码 | 已解决 | 增加 `lastTakeover`，新进程统一转候选确认流程。 |
| A10：存量 own 补标遗漏 | 已解决 | 覆盖各对账入口及 live／finished。 |
| A11：gen 重用、退出漏清凭证 | 已解决 | 持久化 `nextGen`；退出统一走字段清理流程。 |
| A12：hello 协议、token 泄密、FakeHerdr | 已解决 | chat／gen／nonce、私密写入和保护行解析均已补。 |
| A13：孤儿终端条件清理、避让 owner | 已解决 | 在同一锁下检查记录／owner，再按 bot＋gen 清理。 |
| A14：候选类型、Claude 版本路径 | 已解决 | 已补齐。 |
| C1：实际接收消息的 shell 不受保护 | 已解决 | 候选改查 Agent 的直接父进程；跨代迟到消息另有新漏洞，见问题 1。 |
| C2：客户端结束不等于底座排空 | 部分解决 | 登记和按键覆盖已补；未知操作仍可越过放开、进入新绑定，风险不限于文中接受的“迟到文字”。 |
| C3：占坑未覆盖完整互斥协议 | 已解决 | 全局锁覆盖认领、写删绑定与对账，gen 在认领时分配。 |
| C4：对账／解绑／握手状态冲突 | 部分解决 | 原有四处冲突已消除；锁内调用放开、握手成功与取消竞争仍未闭合。 |
| C5：只核对 gen、误用过滤快照 | 已解决 | 全标签校验；过滤快照缺失时单独 get，保留 transient。 |
| C6：放开后 outbox 仍被接收 | 部分解决 | 普通文件已有 gen；但 releasing 全收，缺少写入截止边界。文件删除后回退旧环境身份的问题也仍在。 |
| C7：旧会话共享 bot 级文件 | 部分解决 | 持有旧 gen 的 CLI 输出会被拒；迟到指令在重新绑定后启动 CLI，却会读取新 gen，仍能串入新绑定。 |
| C8：own 终端进入接管候选 | 已解决 | 候选明确排除 own；兼容补标也避让接管记录。 |
| C9：代次、进程实例、ready 持久化恢复 | 部分解决 | 高水位及 pidStart 已补；跨文件提交、ready 恢复完整性检查、运行中重连的 pidStart 校验仍缺。 |
| C10：候选、权限、适配层、start 契约 | 已解决 | 相关字段、权限拆分、send options 和重新确认路径已补。 |

以下按严重程度列第三稿仍会导致错误行为的问题，含未闭合的第二轮问题。

**1. P0：未知发送跨代存活，固定 delimiter 的保护只能覆盖单个绑定**

- **位置：**[12.6 保护行与未知结果](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1190)、[12.9 移除 owner](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1258)。
- **场景：**A 代发送断线但底座仍等待；Server 放开 A，并允许同一终端建立 B。随后 Agent 退出，A、B 的文字依次落入 shell。A 打开 heredoc；B 只剔除 B 的 delimiter，正文若包含 A 的结束标记，就能关闭 A 的 heredoc，使后续正文进入 shell 执行。旧标记可能来自历史提示内容，并非不可见秘密。
- **后果：**违反“不往 shell 执行任何东西”。此外，迟到指令若落入新绑定的 Agent，随后启动的 CLI 会读取 B 的绑定文件，输出携带新 gen；迟到审批按键也可能操作新会话。这些均超出“文字迟到但身份已失效”的风险描述。
- **建议：**结果未知时保留终端隔离／占坑，底座确认完成或取消前禁止重新绑定。若要允许跨代并存，必须同时解决跨代保护行、迟到按键和执行来源身份，不能仅靠 outbox gen。

**2. P1：binding 状态禁止审批按键，握手审批无法完成**

- **位置：**[12.3 状态表](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1111)、[12.6 同步准入](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1184)、[12.8 hello 握手](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1240)。
- **场景：**非 bypass Agent 执行 `crew hello` 时弹审批卡片。所有审批按键必须经过 `sendToTakeover`，但其准入引用状态表，而 binding “只发接管说明”。
- **后果：**用户无法通过 Crew 批准 hello，握手最终超时。
- **建议：**binding 明确允许本绑定的审批按键；同时定义握手期审批附言是否允许，避免绕过统一入口。

**3. P1：锁内进入放开流程，与放开流程再次取锁冲突**

- **位置：**[12.6 Agent 退出](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1204)、[12.9 release](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1252)、[12.10 对账](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1275)。
- **场景：**对账要求在 `takeoverOps` 内遍历并“转入放开流程”；Agent 退出也要求在锁里转入该流程。`release` 第一步却再次取得同一把锁。
- **后果：**按现有非重入互斥方式实现并等待调用，会自锁；若改为锁内等待完整放开，还违反“不在锁里等 inflight”，阻塞所有接管操作。
- **建议：**拆成锁内的状态转换函数和锁外的唯一收尾任务。对账／退出处理只完成转换、登记任务，出锁后执行等待和拉取；明确禁止嵌套获取 `takeoverOps`。

**4. P1：hello 成功提交缺少条件转换，取消发送也没有完整返回契约**

- **位置：**[12.8 后台握手第 5 步](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1244)、[12.6 第 3 步](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1189)。
- **场景：**hello 已匹配、成功 continuation 尚未取得锁时，用户先点放开，将记录改为 releasing。握手第 5 步仍只写“记录改 ready”，没有要求当前仍是同一 gen 的 binding、未取消。另一方面，verify 期间放开导致第 3 步“不发”，处理表没有对应结果。
- **后果：**握手可能把 releasing 恢复成 ready，与解绑并发；取消的 DM／转发可能留在 sending，群租约或预建占用也可能不释放。
- **建议：**成功提交必须条件检查 `(botId, gen, state=binding, task, abort)`；不满足即取消。为二次校验失败定义显式 `cancelled` 结果，逐调用方规定 delivery、占用及租约收尾。

**5. P1：releasing 全收同代 outbox，无法区分放开前后写入**

- **位置：**[12.3 releasing](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1113)、[12.4 代次验收](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1137)、[12.9 最后拉取](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1257)。
- **场景：**HTTP 已返回 202，Server 仍在等 inflight。Agent 此时读取尚未删除的绑定文件写消息，或此前启动的 CLI 此时才完成落盘；文件带当前 gen，按 releasing 规则正常入库。
- **后果：**放开后新生成的消息、bot→bot 转发仍被接收，与 12.4 的保证和测试要求相反。gen 只能区分绑定，不能区分同一绑定内的写入时刻。
- **建议：**明确一个可实现的写入截止边界及拉取屏障协议；或将契约改为“收尾截止前仍可能接受消息”。仅增加时间戳比较也不足以解决已启动 CLI 延迟提交。

**6. P1：最后一次拉取失败后仍封闭代次，会丢掉放开前已保存的消息**

- **位置：**[12.9 第 4–5 步](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1257)、[12.10 cleanup](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1279)。
- **场景：**机器离线，unbind 和最后拉取均失败；第 5 步仍进入 cleanup，而 cleanup 不接受 outbox。机器恢复后，放开前已落盘的文件会被拒。即使在线，现有 [`pull()`](/Users/zhengxiwan/ide-workspace/icrew/packages/server/src/core/crew.ts:1108) 也是后台触发，并不表示完整扫描成功。
- **后果：**违反“放开前写出的消息不会丢”。`resumeRelay()` 同样是后台启动收尾，不能据调用返回认定转发已经完成。
- **建议：**使用可等待、覆盖续批的拉取屏障，明确失败重试状态；消息收尾成功前保留旧 gen 的收尾资格。转发也应以完成凭证为准，再允许换绑／删除。

**7. P1：多文件提交没有恢复判据，ready 记录可能接回未完整提交的 bot**

- **位置：**[12.8 请求提交](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1230)、[ready 提交](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1244)、[12.10 ready 恢复](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1282)。
- **场景：**`takeovers.json` 已写 ready，bot.json 的握手字段尚未成功落盘便崩溃。恢复表只检查终端标签、pid 和 pidStart，然后 adopt。请求阶段也可能先成功写 binding，再因 bot.json 写失败而只回滚内存。
- **后果：**未完整提交的绑定被当成 ready，能力／凭证状态不一致；失败请求遗留磁盘记录，内存却认为可再次认领。另外，运行中重连只核对 PID，漏掉 core／机器恢复后的 PID 复用。
- **建议：**定义带 gen 的提交凭证和写入顺序，ready 恢复核对 bot 存在、完整凭证、绑定文件及运行意图；部分写入统一进入可恢复收尾，不能只回滚内存。实例重连时同样校验 pidStart。

**8. P1：异步删除没有持久化删除意图**

- **位置：**[12.9 删除](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:1263)。
- **场景：**DELETE 返回 202，记录进入 releasing；后台完成删除前 Server 重启。持久记录只有 releasing，没有“完成放开后删除”的标志。
- **后果：**对账只恢复放开，用户已提交的删除丢失，bot 留在 stopped。正常运行时，放开完成到后台删除之间也可能接受重新接管，随后旧删除任务清理新绑定的 bot 级文件。
- **建议：**返回 202 前持久化 `deleteRequested`／删除墓碑；它必须阻止 start、换绑等操作，恢复后继续完成删除。

改完再开工。
## 处理

第三轮两边的问题全部并入第四稿（定稿），见 docs/design.md 第 12 节开头的说明。按 P2a 的做法不再开新一轮规格评审，剩下的留到代码交叉评审时核对。
