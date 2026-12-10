# 后端代码交叉评审（agy，P1：`packages/shared` / `packages/server` / `packages/cli`）

对照 `docs/design.md` 第 4 节、第 7 节与第 8 节，通读了 `packages/shared`、`packages/server`（含 `RealHerdr`、`RealMachineOps`、`Crew`、`Approvals`、`ChatStore`、`BotStore`、`http/app.ts`）和 `packages/cli/crew.sh`。

整体评价：分层清晰、`shared` 契约紧凑直观、`KeyedMutex` + JSONL 快照截断 + outbox 拉取单路径的整体设计非常扎实；但在并发交错、`hc` 进程异常处理、以及审批/重启接回的边界时序上存在若干需要修复的缺陷。

---

## 必须修

### S1 `deliverLoop` 未纳入 `lifecycle` 串行队列且缺少错误捕获，与 `deleteBot` / `stopBot` 并发会崩溃或误停新终端
- **位置**：`packages/server/src/core/crew.ts:217-253`、`packages/server/src/core/crew.ts:436-483`
- **复现 / 推理**：
  1. 设计文档 8.5 要求「每个 bot 的启动、停止、删除、投递在同一个串行队列里执行，不会并发；`stop` 和 `DELETE` 会先中止正在等待的握手或投递重试」。但实际 `doStart`/`stopBot`/`deleteBot` 走 `this.lifecycle.run(id, ...)`，而 `deliverLoop` 只用独立的 `rt.delivering` 标记并发跑。
  2. 当 `deliverLoop` 正卡在 `await this.d.hc.send(...)`（`RealHerdr` 超时 90s）时，若用户调用 `DELETE /api/bots/:id`：`deleteBot` 会先 `chats.archive(chatId)`（从 `this.chats` 删除该会话）并 `rt.delete(id)`。随后 `hc.send` 返回或抛错，`deliverLoop` 执行 `await this.chats.update(chatId, next.id, ...)` → `mustGet(chatId)` 抛 `Error: chat dm-xxx not found`。而 `kick(id)` 第 444 行是 `void this.deliverLoop(id).finally(...)`（**没有 `.catch()`**），Node 26 下未处理的 Promise rejection 会直接导致 **Server 进程崩溃**。
  3. 同理，若 `deliverLoop` 正在 `hc.send` 期间用户先 `stopBot` 再立刻 `startBot`，旧的 `deliverLoop` 收到 `finished` 后会执行第 473 行 `this.markStopped(id)`，把**刚重新启动的新终端**错误置成 `stopped`。
- **修法**：
  - 给 `deliverLoop` 绑定代次（例如本次启动的 `terminal` 地址 / `runGen`）及 `AbortController`，`hc.send` 返回后先核对 bot/chat 仍存在且 `rt.terminal === sentTerminal`，不一致则不再调用 `markStopped` 或 `chats.update`；
  - `deleteBot` 删除/归档前等待正在进行的 `deliverLoop` 结束（或在 `chats.update` 对已归档 chat 做安全保护），且 `kick()` 必须挂 `.catch()` 记录日志，避免未捕获拒绝崩进程。

### S2 `Approvals.onBlocked` 与 `expireFor` / `dropBot` 并发竞态会产生幽灵卡片；`resolve` 在按键前失败也把卡片烧成 `failed`
- **位置**：`packages/server/src/core/approvals.ts:69-128`、`138-182`
- **复现 / 推理**：
  1. `onBlocked` 第 70 行先 `await this.hc.read(ctx.terminal)`，直到第 124 行才写入 `this.entries`。如果 `onStatus(blocked)` 正在 `await hc.read` 期间：
     - 终端离开 `blocked`（或被停止/删除），`expireFor(term)` / `dropBot(id)` 先执行（此时 `entries` 里还没有这张卡）；随后 `hc.read` 返回，`onBlocked` 照常创建一张 `pending` 卡片并推送 SSE——留下**永远卡在界面上的幽灵审批卡片**。
     - 或者 `reconcile` 与 `onStatus(blocked)` 同时触发两次 `onBlocked`，双方在读屏期间都看不到对方，可能建出重复卡片和重复 notice。
  2. `onBlocked` 第 91–94 行在 `e.approval.state === 'resolving'` 且签名相同时，会直接改写 `e.statusMs = ctx.statusMs; e.turn = ctx.turn`，破坏 `resolve` 正在进行的复核快照。
  3. `resolve` 第 149–174 行把 `hc.get`、`hc.read` 和 `hc.keys` 放在同一个 `try/catch` 里：如果在真正调用 `hc.keys` **之前**远程机器临时断线（`unavailable`）或 `hc.get` 超时，第 171 行会直接把卡片永久标成 `failed`（「按键失败，请去看屏幕」），实际上根本还没按键；若此时 `dropBot` 已作废卡片，`resolve` 结束时又会覆盖成 `resolved`/`failed`。
- **修法**：
  - `onBlocked` 按 `terminal` 串行（`KeyedMutex`），并且在 `await hc.read` 返回后通过回调/检查确认该终端仍处于相同的 `blocked`（或探测态 `status === null` 且未停止）再建卡；
  - 第 90 行仅对 `state === 'pending'` 更新 `statusMs`/`turn`，不要修改 `resolving` 中的卡片；
  - `resolve` 把 `hc.get`/`hc.read` 复核阶段与 `hc.keys` 阶段分开：复核阶段遇 `not_found` 判 `expired`，遇 `unavailable`/`disconnected`/`timeout` 回滚为 `pending` 并抛出 503 `MACHINE_OFFLINE`/`HERDR_UNAVAILABLE`；只有 `hc.keys` 本身抛错才标 `failed`。同时在 `hc.keys` 返回后检查卡片是否已被 `dropBot` 作废。

### S3 `RealHerdr` 的三处稳定性缺陷：`stdin` 无 `error` 监听（`EPIPE` 崩进程）、`spawn` 失败不重连、`events.subscribe` 响应与通知乱序丢事件
- **位置**：`packages/server/src/herdr/real.ts:51-91`、`151-167`、`264-311`
- **复现 / 推理**：
  1. **`EPIPE` 崩进程**（`real.ts:54, 89`）：`RpcConn.start()` 未给 `p.stdin` 挂 `error` 监听。如果 `hc connect` 子进程刚好退出而此时 `call()` 执行 `p.stdin.write(...)`，Node 会触发未捕获的 `stdin` `error`（`EPIPE`），**直接崩溃整个 Server**。
  2. **`spawn` 失败死锁**（`real.ts:58-69`）：`p.on('error', ...)` 只打日志，不清理 `this.proc`、不 reject `this.pending`、也不调 `this.onExit()`。一旦 `spawn` 失败（未触发 `exit`），`alive` 永远为 `true`，后续所有 RPC 挂死直到超时且永不重连。此外 `RpcConn.stop()`（第 72–77 行）未 reject/清理 `this.pending` 及定时器。
  3. **`events.subscribe` 响应与紧随事件乱序 / 丢事件**（`real.ts:274-280, 307-310`）：`onLine` 对 `events.subscribe` 的响应调用 `pd.resolve(r)` 后，`.then()` 在下一微任务才执行 `this.eventsSeq = r.seq` 并发送 `snapshot`；但同一个 stdout 数据块里紧跟其后的 `event` 通知由 `readline` 同步回调 `onEventNote`，会**抢在 `.then()` 之前执行**：
     - 若是 `herdr-core` 重启后重连（旧 `eventsSeq` 很大、新 `seq` 从小开始），紧随快照后的事件会命中 `seq <= this.eventsSeq` 被**静默丢弃**；
     - 若是首次连接（`eventsSeq = 0`），该事件会比 `snapshot` 先进入 `Crew`，随后 `.then()` 再把 `eventsSeq` 回退覆盖成 `r.seq` 并重放旧 `snapshot`。
     - 另外 `.then()` 里未判断 `if (this.events !== conn) return`，慢响应可能覆盖新连接的 `eventsSeq`。
  4. **`rpc` 重连 `hello` 超时不重试**（`real.ts:160-163`）：`this.rpc.call('hello', ...)` 失败时被 `() => {}` 吞掉，未调用 `stop()` 触发下一轮退避重连。
- **修法**：
  - `RpcConn.start()` 加上 `p.stdin.on('error', ...)`；`p.on('error')` 与 `exit` 走统一的清理与 `onExit()`（带防重入标记）；`stop()` 中 reject 所有 `pending` 并 `clearTimeout`；
  - `RealHerdr.startEvents()` 连接建立后先进入缓冲态（`subscribed = false`），收到 `events.subscribe` 响应时校验 `this.events === conn`，立即更新 `this.eventsSeq = r.seq`、派发 `snapshot`，再过滤掉 `seq <= r.seq` 并重放缓冲的通知；
  - `rpc` 重连 `hello` 失败时主动 `this.rpc.stop()` 触发重新退避。

### S4 `reconcile` 与 `doStart` 接回逻辑漏洞：忽略 `wantRunning` 复活已停止 bot、缺失 `workingTimer`、部分启动态无法收敛
- **位置**：`packages/server/src/core/crew.ts:324-336`、`607-612`、`623-663`、`674-694`
- **复现 / 推理**：
  1. **`wantRunning` 未生效**：`BotStore` 持久化了 `wantRunning`（`stopBot` 写 `false`，`startBot` 写 `true`），但全仓没有任何地方读取它。若 `stopBot` 时远程机器短暂不可达导致 `killQuietly` 静默失败，之后机器恢复触发 `reconcile`（第 639–647 行）看到活终端，会直接把用户已停止的 bot 置回 `phase = 'running', ready = true` 复活。
  2. **接回 `working` 终端不启 `workingTimer`**：`workingTimer`（每 10 秒拉一次 outbox）只在 `onStatus`（第 607–612 行）创建；`reconcile`（第 639–655 行）和 `doStart` 接回活终端（第 327–336 行）都没有按 `t.status?.state === 'working'` 启动 `workingTimer`，Server 重启或 `hc` 重连后若 bot 正在长时间干活，中途进度要等 60 秒 `sweep` 才能拉回。
  3. **`doStart` 接回活终端未处理 `blocked` 与 `status === null`**：`doStart` 第 327–335 行看到 `live` 终端直接 `rt.ready = true` 返回，既没有为 `blocked` 终端建审批卡，也没考虑终端可能仍停留在启动目录信任框（`status === null`）。
  4. **`reconcile` 漏处理 `phase === 'starting'` 时终端已消失**：第 656 行只判断 `else if (rt.phase === 'running')`，若 `starting` 期间 `hc` 断线错过了 `finished` 事件，重连快照里已没有该终端，但 `doStart` 仍会傻等满 3 分钟 `handshakeMs` 超时。
  5. **离线删 bot 后的远端清理漏触发**：`pollMachines` 第 679 行 `if (prev && m.online) cameBack.push(m.name)`。如果删 bot 时远端离线，随后 Server 重启且重启时远端已恢复在线，`prev` 为 `undefined`，不会进入 `cameBack`，`deletedBotIds` 的远端 outbox 目录永不清理。
- **修法**：
  - `reconcile` 看到活终端时若 `!b.wantRunning`，执行 `killQuietly(t.address)` 而不是复活它；
  - 抽取 `syncWorkingTimer(id)` 在 `onStatus`、`reconcile`、`doStart` 接回处统一调用；
  - `doStart` 接回 `live` 终端时，若 `live.status?.state === 'blocked'` 调 `approvals.onBlocked`，若 `live.status === null` 进入 `waitReady`；
  - `reconcile` 在 `!t` 且 `rt.phase === 'starting'` 且 `rt.terminal` 已赋值的场景下，也调用 `markStopped` 唤醒 `waiters`；
  - 启动首次 `pollMachines` 后对在线机器同样执行一次 `deletedBotIds` 的远端清理。

### S5 `/api/login` 限流可被 `X-Forwarded-For` 伪造绕过且内存无界；`interruptBot` 未映射 `HcError` 返回 500
- **位置**：`packages/server/src/http/app.ts:83-103`、`156-160`；`packages/server/src/core/crew.ts:229-233`
- **复现 / 推理**：
  1. `app.ts:157` 取 `c.req.header('x-forwarded-for')?.split(',')[0]?.trim()`。在 `tailscale serve` 反代下，客户端可自行携带伪造的 `X-Forwarded-For: 1.2.3.x`，`tailscale serve` 会在右侧追加真实客户端 IP，导致 `split(',')[0]` 总是取到攻击者可控的值——每次换一个假 IP 即可**彻底绕过每分钟 10 次的登录限流**，且 `RateLimiter.hits`（`app.ts:84`）从不清理过期 key，持续变换假 IP 会导致内存无限增长。
  2. `Crew.interruptBot`（`crew.ts:229-233`）直接 `await this.d.hc.interrupt(rt.terminal)` 未捕获 `HcError`。当远端机器断线（`unavailable`）、终端刚结束（`finished`/`not_found`）或 `hc` 断连（`disconnected`）时，`app.onError`（`app.ts:112-116`）只认 `HttpError`/`CrewError`，于是返回 **HTTP 500 `INTERNAL`（「服务器内部错误」）**，对比 `screen()`（`crew.ts:261-265`）已正确映射了 `NOT_FOUND` / `MACHINE_OFFLINE`。
- **修法**：
  - 登录限流改为取 `X-Forwarded-For` **最右端**（`split(',').at(-1)?.trim()`，或叠加一个全局短窗口限流桶），并在 `RateLimiter.allow()` 中顺带清理过期条目或限制 Map 上限；
  - `interruptBot` 捕获 `HcError`，按 `unavailable` → `MACHINE_OFFLINE`、`finished`/`not_found` → `BOT_BUSY`、`disconnected` → `HERDR_UNAVAILABLE` 转换为 `CrewError`。

### S6 `BotStore.update` 与 `Sessions` 缺少串行锁，并发写会导致更新丢失
- **位置**：`packages/server/src/store/bots.ts:57-63`；`packages/server/src/config.ts:101-140`
- **复现 / 推理**：
  1. `BotStore.update` 读 `this.bots.get(id)` → 合并 `patch` → `await writeJsonAtomic(...)` → `this.bots.set(...)`，期间没有锁。当 `doStart` 执行 `bots.update(id, { tokenHash })`（或 `{ terminal }`）的同时，用户调用 `PATCH /api/bots/:id` 修改 `name`/`persona`，两次 `update` 读到同一份旧 `cur`，后落盘的那一次会**覆盖并丢掉**另一方的改动（可能把刚写入的 `tokenHash` 冲成 `null` 导致 `/bot/notify` 401，或把用户刚改的 `persona` 冲掉）。
  2. `Sessions.create()` / `remove()` 同样没有串行锁，且 `create()` 先 `this.list.push(...)` 再 `await writeJsonAtomic`：多端并发登录/登出时可能互相覆盖 `sessions.json`，且长期运行下过期 session 永不在 `create()` 时清理。
  3. 类似地，`deleteBot` 并发删除两个不同 bot 时对 `config.json`（`deletedBotIds`）的 `saveConfig` 也缺少全局互斥。
- **修法**：
  - `BotStore` 内部引入按 `id` 的 `KeyedMutex` 包装 `save`/`update`/`remove`；
  - `Sessions` 与 `saveConfig` 各自引入单 key 互斥锁，`Sessions.create()` 顺便过滤过期 session 并在 `writeJsonAtomic` 成功后更新或回滚内存态。

### S7 `RealMachineOps.reject` 吞错会导致坏文件无限刷屏 notice；`pull()` 缺 15 秒硬超时且与 `deleteBot` 并发会重建目录
- **位置**：`packages/server/src/herdr/machine-ops.ts:73-75`；`packages/server/src/core/crew.ts:487-546`
- **复现 / 推理**：
  1. `machine-ops.ts:74`：`mv -f -- "$1" "$d/" 2>/dev/null; true`。若 `mv` 失败（如磁盘满或权限异常），错误被完全吞掉，坏文件留在 `outbox/<botId>/`，随后每次 `sweep`（60 秒）或每轮结束都会重新读取它并往聊天里发一条重复的「bot 的一条消息无法读取，已移到 rejected/」notice。
  2. 设计文档 4.2 规定「整个拉取任务有 15 秒截止时间」，但 `crew.ts:503` 仅在批与批之间检查 10 秒软截止，单批 10 个文件若每个 `readText` 触发 30 秒 RPC 超时，`rt.pulling` 会被锁住长达数分钟。
  3. 当 `deleteBot(id)` 删除 bot、归档 chat 并删除远端 `outbox/<id>` 时，若同时有一个 `pull(id)` 正在 `await readText`，恢复后第 522 行因 `!this.chats.has(p.chat)` 进入 `rejectFile`，反而在远端**重新 `mkdir -p` 建出 `outbox/<id>/rejected/`**。
- **修法**：
  - `reject` 去掉 `; true`（仅当源文件已不存在 `[ ! -e "$1" ]` 时返回 0），失败时抛错并记录日志而不是静默刷屏；
  - `pull()` 进入每条文件操作前检查 `this.bots.get(id)` 仍存在且未超 15 秒硬截止（同时可将 `readText` 的超时缩短或带 deadline）；已删除的 bot 直接退出不再调用 `rejectFile`。

---

## 建议

### S8 `packages/cli/crew.sh` 边界加固
- **位置**：`packages/cli/crew.sh:44`、`63-72`、`78-85`、`99-107`
- **推理**：
  1. 第 100 行 `cat >> "$tmp"` 会先把完整 stdin 写入磁盘再在第 107 行检查 `MAX_BYTES`（256 KB），若 Agent 误把几百 MB 输出通过管道送给 `crew say -`，会先写满磁盘再报错。
  2. 第 44 行 macOS 的 `perl` 纳秒回退使用 `Time::HiRes::time` 浮点差值 `($t - int $t) * 1e9`，在秒末（如 `.9999999996`）可能四舍五入成 `1000000000`（10 位），触发 `case` 不匹配从而退化为 `.000000000`。
  3. 第 85 行 `case $bot in *[!a-z0-9-]*)` 允许 `$bot` 以 `-` 开头或超 27 位；第 78–82 行对 `$chat` 也未校验长度上限（`ChatId` 最大 30 字符）。
  4. 第 67–70 行 `notify` 的后台子 shell 没有对整个子 shell 重定向 `</dev/null >/dev/null 2>&1`，在部分 shell 的 `$(crew say ...)` 命令替换下可能短暂继承 fd。
- **修法**：
  - stdin 模式用 `dd bs=1024 count=257 2>/dev/null >> "$tmp"` 或 `head -c $((MAX_BYTES + 1)) >> "$tmp"` 限制最大落盘字节；
  - `perl` 改为 `use Time::HiRes qw(gettimeofday); my ($s,$us)=gettimeofday; printf "%s.%06d000", strftime("%Y%m%dT%H%M%S", gmtime($s)), $us`；
  - 校验 `$bot` 首字符为 `[a-z0-9]` 且 `${#bot} -le 27`；
  - `notify` 外层显式 `</dev/null >/dev/null 2>&1`。

### S9 持久化原子性与异常数据防御
- **位置**：`packages/server/src/util.ts:39-50`、`66-75`；`packages/server/src/store/chats.ts:103`、`214`
- **推理**：
  1. `writeFileAtomic` 在 `writeFile`/`sync` 抛错时未删除已创建的 `.tmp-*` 临时文件，磁盘满或中断后会留下孤儿临时文件；rename 后也可以对父目录做一次 fsync（与设计 7.3 崩溃恢复强度一致）。
  2. `appendJsonlSynced` 使用 `fh.write(string)`，对于最大 256 KB 的单条 bot 消息在极端系统负载下存在理论短写风险（Node `FileHandle.write` 并不保证单次写完全部字节）。
  3. `ChatStore.applySnapshot` 第 103 行 `st.lastTs = Math.max(st.lastTs, Date.parse(m.ts))`：如果某条历史损坏行的 `ts` 无法解析，`Date.parse` 返回 `NaN` 会永久毒化 `st.lastTs`，导致之后每次 `insert()` 的 `new Date(NaN).toISOString()` 抛 `RangeError`。
- **修法**：
  - `writeFileAtomic` 在 `catch` 中 `fs.rm(tmp, { force: true }).catch(() => {})`；
  - `appendJsonlSynced` 改为循环写 `Buffer` 直到 `offset === buf.length` 再 `fh.sync()`；
  - `applySnapshot` 判断 `const parsed = Date.parse(m.ts); if (Number.isFinite(parsed)) st.lastTs = Math.max(st.lastTs, parsed);`。

### S10 HTTP Cookie、静态托管、SSE 内存上限与审批附言错误语义
- **位置**：`packages/server/src/http/app.ts:180`、`264-270`、`315-323`；`packages/server/src/core/crew.ts:294-305`
- **推理**：
  1. `app.ts:180`：`deleteCookie(c, SESSION_COOKIE, { path: '/' })` 未带 `secure: secureCookie, httpOnly: true, sameSite: 'Strict'`，HTTPS 生产环境下最好与 `setCookie` 属性保持完全一致。
  2. `app.ts:319`：静态文件回退只检查了 `existsSync(file)` 而非 `statSync(file).isFile()`，请求已存在的目录路径（如 `/assets`）会进入 `serveStatic` 后落到 404 而非 SPA `index.html`。
  3. `app.ts:264-270`：SSE `queue` 没有上限，若手机客户端休眠或弱网导致写入阻塞，事件队列会持续堆积；建议设上限（如 1000 条），超限时关闭连接让前端走 8.3 断线恢复。
  4. `crew.ts:301-303`：`resolveApproval` 在 `hc.keys` 已经成功后再调 `sendUserMessage` 发拒绝说明，若后者异常会让整个 `POST /api/approvals/:id` 返回 500，前端会误以为按键本身失败；建议捕获并记录日志/notice，仍返回已 `resolved` 的 `Approval`。

### S11 `agentArgv` 的 `--allowedTools` 与 `$HOME` 特殊字符兼容性
- **位置**：`packages/server/src/core/prompts.ts:56-65`
- **推理**：第 63 行拼出 `Bash(${h}/.crew/bin/crew say *)`。若某台执行机器的 `$HOME` 路径包含空格或括号（较少见，但在 macOS 自定义用户目录下可能存在），规则语法会被破坏；另外建议在真实联调时核实目标机器 Claude Code 版本对空格通配 `Bash(cmd *)` 与冒号通配 `Bash(cmd:*)` 的支持，避免启动参数报错或仍弹审批框。

### S12 契约与前后端协同小优化
- **位置**：`packages/server/src/core/crew.ts:674-682`；`packages/server/src/store/chats.ts:206-208, 247-254`；`packages/server/src/approvals/approval-view.ts:39-47, 184-207`
- **说明**：
  1. **机器列表移除**：`pollMachines` 只遍历 `hc.machines()` 返回的新列表，如果某台远程机器被从 `hc` 移除，旧条目会永远留在 `this.machines` 里，前端「新建 Bot」下拉框仍会显示它。建议对不在新列表里的非本机条目置 `online: false` 并广播 `machine.upsert`（或在 `shared` 中补充移除事件）。
  2. **冗余 `chat.upsert` 广播**：`ChatStore.update` 仅修改消息 `delivery` 时会顺带广播一次内容未变的 `chat.upsert`；`ChatStore.markRead` 在 `throughSeq <= readThroughSeq` 无变化时也会广播 `chat.upsert`。前端按 `ver` 合并能正确忽略，但减少无效广播可降低多端流量。
  3. **注释与风险标签小缺口**：`approvals.ts:189` 注释提到 `GET /api/approvals/:id`，但 `app.ts` 无此路由；`approval-view.ts:39` 注释说「没有 Enter」，实际第 46 行包含 `Enter`（代码符合设计 4.5，注释过时）；设计 4.5 / 8.2 提到的「写 cwd 以外」风险标签目前 `approval-view.ts` 尚未实现（需要把 `bot.cwd` 传给 `buildApprovalView`）。

---

## 处理结果（Claude Code）

逐条核实，S1–S7 全部成立并已修；建议项按下面处理。新增回归测试 6 个（server）+ 2 个（cli），全部测试通过，`pnpm smoke:real` 真机冒烟通过。

- **S1（已修）**：`kick` 接住 `deliverLoop` 的异常；发送前记下终端地址，发送返回后会话已归档就直接退出，只有「发送时的终端仍是当前终端」才 `markStopped`。没把投递放进 lifecycle 锁：`hc.send` 最长 90 秒不可中断，放进去会让「停止」卡住。测试：投递中删除、投递中停止再启动。
- **S2（已修）**：`onBlocked` 按终端串行；用作废计数（`expireFor` / `dropBot` 会加一）判断读屏期间提示框是否已消失，消失就不建卡。`resolving` 的卡片不再被改快照。`resolve` 分成复核和按键两段：复核阶段 `not_found`/`finished` 判 expired，断线/超时退回 pending 并返回 503；只有按键本身出错才标 failed。测试：读屏期间 unblock、复核时 herdr 断线。
- **S3（已修）**：stdin 加 `error` 监听；`error`/`exit` 走同一个只触发一次的收尾；`stop()` 立即 reject 挂起请求；`events.subscribe` 的响应在读到它的同一个同步回调里处理（`onResultSync`），并校验 `this.events === conn`；rpc 重连后 hello 失败会关掉连接再退避重连。真机冒烟验证。
- **S4（已修）**：新增 `StoredBot.briefedTerminal`（完成就绪握手的终端）。Server 重启或 `doStart` 时只接回这个终端；`wantRunning=false` 或握手没完成的活终端会被结束，并发提示。接回时补建审批卡片、启动 working 定时拉取（`syncWorkingTimer`）。`doStart` 开头清掉旧终端地址；启动中终端消失时立即失败。Server 启动后第一次看到在线的机器也会清理已删除 bot 的 outbox。测试：重启时已停止的 bot 不复活、握手中断的终端被结束。
- **S5（已修）**：限流取 `X-Forwarded-For` 最右边的地址，另加不分 IP 的总上限（30 次/分钟），Map 超过 1000 条时清理过期项。`interruptBot` / `screen` 统一用 `toCrewError` 映射错误码。
- **S6（已修）**：`BotStore` 先同步改内存、再按 id 串行落盘（写的是落盘那一刻的最新值，已删除的不写回）；`Sessions`、`saveConfig` 同样串行写；`Sessions.create` 顺带清理过期项。测试：并发 update。
- **S7（已修）**：`reject` 不再吞错（文件已不存在时算成功）；移不走的坏文件记进 `stuckFiles`，之后的拉取跳过，只提示一次。截止时间改为逐个文件检查；每读一个文件前都确认 bot 还在，删除后不再碰它的目录。
- **S8（已修 3 条，1 条不改）**：stdin 用 `head -c` 限制读入字节数；`CREW_BOT` 校验首字符和长度，chat 校验长度；notify 的子 shell 显式重定向。**perl 那条不改**：`%09d` 是截断、不是四舍五入，最大只到 999999999。测试：超长 stdin、格式不对的 CREW_BOT。
- **S9（已修）**：`writeFileAtomic` 失败时删除临时文件，rename 后 fsync 目录；`appendJsonlSynced` 改用 `fh.writeFile`（保证写完）；`lastTs` 遇到无法解析的时间不再变成 NaN。
- **S10（已修）**：`deleteCookie` 的属性和 `setCookie` 一致；静态文件改用 `isFile` 判断；SSE 队列超过 1000 条就断开，让前端重连后重新同步；审批说明入队失败时只发提示，不影响已经 resolved 的返回。
- **S11（已修）**：home 路径里有空格、括号等字符时，只用 `$HOME` / `~` 两种写法。`Bash(cmd *)` 写法已在 acceptEdits 模式真机验证不弹审批。
- **S12**：从 hc 移除的机器标成离线（已修）；approval-view 的过时注释已改，`GET /api/approvals/:id` 注释已改。冗余的 `chat.upsert` 不改（前端按 ver 合并，P1 流量可以忽略）。**「写 cwd 以外」风险标签留到 P2**：要从命令里可靠识别路径，启发式容易误报，P1 先靠命令原文 + 现有标签。
