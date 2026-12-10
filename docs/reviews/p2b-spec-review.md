# P2b 规格评审（第 11 节）

## 第一稿：codex

全程只读，未修改文件。以下是需要先修正规格的问题。

1. **[高] 新增 bot 消息与旧身份提示冲突，且没有升级门槛。**  
   **位置：**[11.2–11.3](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:919)、[briefPrompt](/Users/zhengxiwan/ide-workspace/icrew/packages/server/src/core/prompts.ts:35)。  
   **场景：**已上线 bot 接回后不重新握手，旧提示明确说“`<crew-message>` 里是用户的请求”；新规格却用同一标签投递 bot 消息，并要求 `BRIEF_VERSION` 不变。  
   **后果：**来源规则互相矛盾，旧 bot 还可能把对方的话视为用户授权；也收不到新增的命令说明。  
   **建议：**修改身份规则，明确按 `from/trust` 判断来源；提升协议版本，规定旧终端升级前不能接收 bot→bot 投递，或设计明确的补充握手。

2. **[高] 终端占用不能标识“正在处理哪一条投递”。**  
   **位置：**[11.3 hop 规则](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:935)、[调度器](/Users/zhengxiwan/ide-workspace/icrew/packages/server/src/core/crew.ts:701)、[occupy](/Users/zhengxiwan/ide-workspace/icrew/packages/server/src/core/crew.ts:810)。  
   **场景：**P1/10.5 允许 working 时继续投递 DM；先投 hop=1，再投 hop=2 或用户消息时，多次发送共用同一个 `Occupancy`。  
   **后果：**无法唯一确定随后 `crew message` 应继承哪个 hop；直接覆盖会低估或高估，逐条独占等待结束又会改变现有 DM 语义。  
   **建议：**明确选择保守的占用级累计规则，例如同一占用取所有输入 hop 的最大值，用户消息不清零；或者明确修改 DM 调度语义。不能继续写成“一条投递期间”。

3. **[高] 按拉取时的占用推导 hop，会在结束、重启和迟到拉取时失效。**  
   **位置：**[11.3](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:935)、[onStatus](/Users/zhengxiwan/ide-workspace/icrew/packages/server/src/core/crew.ts:1214)、[releaseOcc](/Users/zhengxiwan/ide-workspace/icrew/packages/server/src/core/crew.ts:823)。  
   **场景：**bot 写出回复后立即结束；`pull()` 异步执行，占用可以先释放，甚至开始下一项工作，之后才读到文件。Server 重启也只恢复 `terminal/baseline`，没有来源链信息。  
   **后果：**本应 hop=3 被拒的回复可能重新按 hop=1 入库，循环限制失效。  
   **建议：**把来源上下文绑定到生成消息时可记录的投递/执行标识，并持久化其 Server 侧 hop；明确上下文退休、拉取屏障、重启恢复及未知上下文的拒绝规则。不能只查询当前 `rt.occ`，也不能信任 bot 自报 hop。

4. **[高] 跨 bot 投递缺少贯穿存储、调度和恢复的分类契约。**  
   **位置：**[11.3](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:932)、[appendBot](/Users/zhengxiwan/ide-workspace/icrew/packages/server/src/store/chats.ts:422)、[pendingUserMessages](/Users/zhengxiwan/ide-workspace/icrew/packages/server/src/store/chats.ts:531)。  
   **场景：**现有 `appendBot` 不保存 `delivery`；调度、启动时 sending→unknown 恢复、群租约准入和排队计数都只查询用户消息。  
   **后果：**仅按规格给消息添加 queued，仍可能永远不投递；只改 pump，又会漏掉恢复及群回合 FIFO。反过来，若泛化为“所有 bot 消息都可投递”，会把 bot 自己的 `say` 再喂回自己。  
   **建议：**定义持久化的跨 bot 消息判别字段及接收者；统一可投递消息查询，并明确覆盖上述所有路径，保持普通 `say` 不触发投递。

5. **[中] hop/限流检查与 outbox 去重的顺序没有规定。**  
   **位置：**[11.3](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:935)、[拉取删除流程](/Users/zhengxiwan/ide-workspace/icrew/packages/server/src/core/crew.ts:1049)。  
   **场景：**目标消息已 fsync，但源文件删除失败，下次再次拉取；期间占用上下文或每小时计数已变化。  
   **后果：**同一个已成功消息可能再次占额度，或被重新判为超限并产生错误 notice；内存限流还会在重启后清零。  
   **建议：**先按稳定消息键查询既有接收结果，重复文件不重新计数、不重算 hop、不再次唤醒；明确“每小时”的窗口和重启恢复方式，以及计数与入库的原子边界。

6. **[中] `--add-dir` 实际放开整个 outbox，与“自己的 outbox”承诺不符。**  
   **位置：**[11.2 启动参数](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:912)。  
   **场景：**同一机器有多个 bot，Codex 获得 `<home>/.crew/outbox` 的写权限。  
   **后果：**它能改删其他 bot 的待发消息，也能在其他 bot 目录写消息，而 Server 按目录认定发送者。第 7.4 已接受同用户信任边界，但这里仍不能宣称沙箱仅放开自己的目录。  
   **建议：**预建目录后只传 `--add-dir <home>/.crew/outbox/<botId>`；文案准确描述同用户信任边界。

7. **[中] Claude 的新 CLI 命令没有纳入现有免审批规则。**  
   **位置：**[11.3–11.4](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:928)、[agentArgv](/Users/zhengxiwan/ide-workspace/icrew/packages/server/src/core/prompts.ts:145)。  
   **场景：**Claude 在非自动批准模式执行 `crew message` 或只读的 `crew whoami`；当前允许列表只有 say/pass/need。  
   **后果：**新功能会额外停在权限审批，旧终端的启动允许列表也不会随脚本更新。  
   **建议：**明确新增命令的允许规则及已有终端升级方式；`whoami` 是无参数命令，需要对应的精确匹配规则。

8. **[高] Codex 相对方向键要求签名包含光标，解析器还必须贯穿复核路径。**  
   **位置：**[11.2 审批解析](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:920)、[审批复核](/Users/zhengxiwan/ide-workspace/icrew/packages/server/src/core/approvals.ts:184)。  
   **场景：**建卡时光标在第一项，用户在终端移动了光标后再点卡片；或者只在建卡时按 agent 选择 Codex 解析器，复核仍调用旧解析器。  
   **后果：**若沿用编号权限框不含光标的签名，相对方向键会选错，可能选中永久放行；若复核解析器不同，则卡片每次都失效。  
   **建议：**明确 Codex 签名包含完整命令、选项和当前光标；agent 必须保存在审批上下文中，建卡与复核使用同一个解析器。新增“移动光标后旧卡失效”的测试。

9. **[高] Codex 命令只取 `$ ` 后一行，会隐藏实际批准内容。**  
   **位置：**[11.2](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:921)、[现有审批展示契约](/Users/zhengxiwan/ide-workspace/icrew/packages/server/src/approvals/approval-view.ts:18)。  
   **场景：**批准多行 shell、heredoc 或终端折行的命令。  
   **后果：**卡片只展示第一行，后续危险操作不进入主要命令展示，违背第 4.5 节“命令必须能看全”。此外 `Reason` 指定写入 `detail`，现有 `ApprovalView` 对应字段实际是 `explanation`。  
   **建议：**定义完整命令区域及折行处理；截屏不完整时明确标记，不能作为完整命令展示；Reason 映射到 `explanation`，风险扫描覆盖完整区域。

10. **[中] whoami 更新触发不覆盖文件内容的全部依赖。**  
    **位置：**[11.4](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:942)、[updateBot/updateRoom](/Users/zhengxiwan/ide-workspace/icrew/packages/server/src/core/crew.ts:262)。  
    **场景：**A 改名，B 的 whoami 含 A 的名字；或只改群标题/目标、删群、删除其他成员。B 本身没有发生资料变更或进退群。  
    **后果：**B 的文件长期保留错误成员和目标。远程机器离线时更新失败，也未规定恢复补写。  
    **建议：**按依赖更新所有受影响成员；补充群修改、删群、删 bot 的触发，并规定离线脏标记、重连重建和 Server 接回已有终端时重建。

11. **[中] whoami 读取会撞上原地覆盖，规格没有一致性保证。**  
    **位置：**[11.4](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:942)、[ops.writeText](/Users/zhengxiwan/ide-workspace/icrew/packages/server/src/herdr/machine-ops.ts:54)。  
    **场景：**Agent 执行 `whoami` 时 Server 正通过 `file.write` 覆盖文件；或短时间连续变更触发多个异步写入。  
    **后果：**可能读到空文件/半份资料，或旧写入晚完成覆盖新资料。现有 `writeText` 没有原子替换和版本排序契约。  
    **建议：**每 bot 串行生成快照，使用临时文件加原子 rename；明确文件不存在及读取失败的 CLI 行为。

12. **[中] 搜索定位会与现有自动滚动、已读逻辑冲突。**  
    **位置：**[11.5](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:954)、[ChatView](/Users/zhengxiwan/ide-workspace/icrew/packages/web/src/components/ChatView.tsx:179)、[分页加载](/Users/zhengxiwan/ide-workspace/icrew/packages/web/src/context/CrewContext.tsx:285)。  
    **场景：**从搜索打开未加载会话，再连续补页。现有首次加载会滚到底部并将最新消息标为已读，之后消息数量变化也可能继续吸底；普通上翻另有滚动位置补偿。  
    **后果：**搜索目标定位被覆盖，且用户只想看历史命中却把最新消息全部标为已读。直接复用现有加载函数还只有每页 50 条。  
    **建议：**定义带 `messageId/seq` 的跳转状态；定位期间暂停吸底、普通 prepend 补偿及自动已读，等 DOM 提交后定位；明确取消旧跳转和每页 200 条的专用加载参数。

需先修改
## 第一稿：agy


对照现有代码（`packages/server/src/core/crew.ts`、`core/prompts.ts`、`core/outbox.ts`、`core/approvals.ts`、`approvals/approval-view.ts`、`approvals/blocked-prompt.ts`、`store/chats.ts`、`herdr/machine-ops.ts`、`packages/cli/crew.sh`、`packages/shared/src/`、`packages/web/src/`）评审 `docs/design.md` 第 11 节（L880–970），仅列真实问题。

---

### 一、必须先修的规格问题（实现会直接出错或留安全/死循环漏洞）

#### 1. `crew message` 的 `hop` 判定「以终端占用为准」在现有架构下无法落地，反循环会被绕过或误杀

- **位置**：`docs/design.md:935`；对照 `packages/server/src/core/crew.ts:701-710, 764-788, 810-860, 1214-1215`
- **场景**：
  1. **异步拉取 vs 同步释放占用的竞态（必然触发）**：`crew message` 走 outbox 文件 + 异步拉取。目标 bot 处理完 `hop=2` 的消息、写完 `crew message` 文件后立刻结束回合；Server 收到 `done`/`turn` 事件时，`onStatus`（`crew.ts:1214-1215`）先发起异步 `this.pull(id)`，紧接着**同步**执行 `this.checkOcc(id)` → `releaseOcc()`，当场把 `rt.occ` 置为 `null`。几十毫秒后（Codex 无网络 notify，甚至可能是几秒后）`pullPass` 才读到这条 outbox 文件，此时 `rt.occ` 早已为 `null`，Server 误判为「不在处理投递期间」，把 `hop` 重置回 `1`。
  2. **DM 允许在 `working` 时流水线投递（`canDeliver` 不看 `rt.occ`）**：`crew.ts:701-710` 只拦 `blocked`，不拦 `working` / `rt.occ`。当目标正在处理一条 `hop=2` 的 `crew message` 时，如果用户发来一条 DM（或另一个 bot 发来 `crew message`），`deliverOne` 会立即投进去并复用同一个 `rt.occ`（`crew.ts:811-813`）：
     - 如果新来的用户消息把 `occ` 的 `hop` 清零 → 仍在执行的 `hop=2` 任务趁机洗白成 `hop=1`（反循环失效）；
     - 如果 `occ` 取 `max(hop)` → 用户的正常请求被污染成 `hop=2`，导致正常业务发 `crew message` 被误拒。
  3. **重启丢失 `hop`**：`hop=2` 的消息尚在目标 DM 队列中（`delivery: 'queued'`）时 Server 重启，如果 `hop` 没持久化在 `Message` 上，重启后投递会退化成 `hop=1`。
- **后果**：`hop > 2` 防循环机制在真实环境下几乎形同虚设（尤其是依赖拉取的 Codex），两台 bot 仍可无限互发直到撞 20 条/小时上限，或在混有用户消息时误拒正常消息。
- **建议**：
  1. `Message` 持久化可选字段 `hop?: number`（仅 `trust === 'bot'` 且有 `delivery` 的跨会话消息携带）。
  2. **在 DM 调度器里把 `trust === 'bot'` 的投递与当前占用隔离**：`bot→bot` 消息投递前要求 `!rt.occ && !working`（与群租约相同的独占准入），并且**在它占用期间不流水线插入下一条用户/bot DM**；
  3. **解决异步拉取竞态**：给 `bot→bot` 投递走和群回合一样的「结束 → `flushOutbox` 拉取屏障 → 清掉当前 `hop` 上下文并释放调度器」流程（或者在 `occ` 解除后保留 `pendingHop` 直到在解除之后发起的一次 `flushOutbox` 完成，才允许清空并开始下一条投递）。这样无论 outbox 在回合中途还是结束后拉到，都能严格、不可伪造地继承 `hop = n + 1`。

---

#### 2. Codex 启动参数 `--add-dir <home>/.crew/outbox` 范围过大，允许跨 bot 伪造消息；`crew need` 写 `$TMPDIR` 在沙箱内可能失败

- **位置**：`docs/design.md:912, 915, 917-918`；对照 `packages/cli/crew.sh:116-117, 177-178`、`packages/server/src/herdr/machine-ops.ts:7-20`
- **场景**：
  1. 11.2 把 `--add-dir` 设为 `<home>/.crew/outbox`（整个父目录），而不是 `<home>/.crew/outbox/<botId>`。同一台机器上如果跑着多个 bot，沙箱内的 Codex（`default` 模式）可以直接往 `~/.crew/outbox/<other-bot>/` 写合法格式的 `.msg` 文件。
  2. `crew.sh:177-178`（`cmd_need`）把 `--option` 临时文件建在 `$TMPDIR`（未设则 `/tmp`；macOS 上 `$TMPDIR` 常为 `/var/folders/.../T/`），并不在 workspace 或 `--add-dir` 放开的路径内。Codex `workspace-write` 沙箱拦截该写入时，`crew need` 会直接失败。
  3. 11.2 L918 写「用 `ops.writeText`/`mkdir` 建好 `~/.crew/outbox/<bot>` 和 `~/.crew/turn`」，但 `MachineOps` 接口（`machine-ops.ts:7-20`）目前没有 `mkdir` 方法，`writeText` 必须写一个文件（如果拿 `writeText` 建 `outbox/<bot>` 会多出一个无用文件）。
- **后果**：
  1. 沙箱内的 Codex bot 可以**冒充同机任意其他 bot** 在群里和对方 DM 发言，完全绕过 `crew message` 的 `trust=bot`、`hop` 与频率限制；
  2. Codex `default` 模式下执行 `crew need` 可能因 `$TMPDIR` 不可写而报错退出。
- **建议**：
  1. 11.2 L912 改为 `--add-dir <home>/.crew/outbox/<botId>`（Server 在 `hc.run` 之前通过新增的 `ops.ensureDir` 用 `umask 077` 预建好 `~/.crew/outbox/<botId>` 与 `~/.crew/turn`）；
  2. `crew.sh` 不仅去掉对已存在目录的 `chmod`，还应把 `cmd_need` 的 `opts` 临时文件从 `$TMPDIR/crew-need.XXXXXXXX` 改为建在 `$dir/.tmp-opts.XXXXXXXX`（即已放行的 `$HOME/.crew/outbox/$bot` 内，且 `OUTBOX_FILE` 正则只收 `.msg`，不会误拉）。

---

#### 3. Codex 启动提示框与权限审批解析存在四处与现有代码冲突/按错风险

- **位置**：`docs/design.md:887-891, 920-925`；对照 `packages/server/src/approvals/approval-view.ts:50-140`、`packages/server/src/approvals/blocked-prompt.ts:61, 171-173`、`packages/server/src/core/approvals.ts:22-31, 94-108, 177-186`、`packages/shared/src/models.ts:233-241`
- **场景与后果**：
  1. **「启动的信任框、更新框沿用 `parseCursorMenu`，光标字符加上 `›`」直接不可用**：
     - 11.1 实测的 Codex 更新框（`› 1. Update now / 2. Skip ...`）和信任框（`› 1. Trust and continue / 2. Back to ...`）**全都是带编号的选项**；
     - 而现有 `approval-view.ts:109` 写死了排除编号行：`&& !/^\s*❯\s+\d+\.\s/u.test(l)`！仅把光标字符加上 `›` 仍然完全匹配不到，启动探测永远识别不出信任框和更新框，Codex 启动卡死到 3 分钟超时。
     - 若落回 `parseBlockedPrompt`（`blocked-prompt.ts:61`），它的 `OPTION_LINE` 允许省略光标，会跳过第 1 行 `› 1. Trust and continue`、只抓到第 2 行 `2. Back to Agent Command Center`，生成一张**只有「退出」选项的错误卡片**！
  2. **方向键相对移动未要求把光标位置写入 `signature`**：
     - 11.2 L923 规定 Codex 权限框用「方向键移到目标 + `enter`」，并「签名防按错沿用 4.5」。
     - 但现有 4.5 的权限框 `blockedPromptSignature`（`blocked-prompt.ts:31, 171-173`）**不包含光标所在行 `selected`**（因为 Claude 按绝对数字键 `1/2/3`，光标在哪无所谓）。
     - Codex 用相对方向键（如 `down, enter`）如果签名里不含当前光标下标 `cur`，一旦终端内光标被移动过，复核通过但按键会**按错选项**（例如把「No」按成「Yes」或「don't ask again」）。
  3. **Codex `turn` 在进入 `blocked` 时即 +1，点「Yes」后若状态瞬间经过 `idle`/`null` 会提前释放终端占用**：
     - 11.1 L888 认为「blocked 时 busy，不会因 turn 前进而解除，对 10.5 没影响」。
     - 实际在 `crew.ts:850-852`：当 Codex 进入 `blocked` 时 `rt.turn` 已变成 `o.baseline + 1`。点「Yes」（走 `resolvePlain`，没有 `awaitingNote`）后，如果 Codex 关闭审批框到真正执行命令之间状态短暂变成 `idle` 或 `null`（或者期间发生一次重连快照导致 `applyTerminal` 把 `rt.turnState` 清成 `null`），`checkOcc` 立刻看到 `rt.turn > o.baseline && !busy`，**在命令还没跑完时就误判回合结束并释放租约**，导致群讨论提前进入下一个 bot、当前 bot 的回复变成迟到消息。
  4. **字段名、风险标签与 `Approvals` 上下文缺口**：
     - 11.2 L921 写 `` `detail` = `Reason:` ``，但 `Approval` / `ApprovalView` 模型里没有顶层 `detail` 字段（`detail` 是单个选项的字段），卡片说明字段叫 `explanation`（`models.ts:237`）；
     - 11.2 L921 写 `` `command` = `$ ` 后面那行 ``，未考虑多行/折行命令：若只取单行，截断的后半段危险命令（如 `&& rm -rf`、`| sh`）既不会展示给用户，也会漏过 `riskTags` 扫描；
     - 11.2 未提及 Codex 权限框也要走 `riskTags(...)` 与 `DONT_ASK`（`Yes, and don't ask again ...` 的 `warning`）；
     - `BlockedContext` / `Entry`（`approvals.ts:8-31`）目前没有 `agent` 字段，`Approvals.build` 与 `Approvals.resolve` 的二次读屏复核（`approvals.ts:184`）无法按 `bot.agent` 选解析器；且 `approvals.ts:97` 的 `auth` 提示文案写死了「登录 Claude Code（运行 `/login`）」。
- **建议**：
  1. 明确 Codex 独立解析器（按 `bot.agent` 分派，且 `BlockedContext`、`Entry` 均保存 `agent` 供 `build` 与 `resolve` 复核使用），启动框（信任/更新）不要简单复用带排除编号逻辑的 `parseCursorMenu`，而是由 Codex 解析器统一解析 `› 1. ...` 列表，并**强制把当前光标下标 `cur` 编入 `signature`**；
  2. 权限框把 `$ ` 起始到选项行之前（或 `Reason:` 之前）的完整命令块全部收入 `command`，`Reason:` 收入 `explanation`，并复用 `riskTags()` 与 `DONT_ASK` 警告；`auth` 提示按 `agent` 区分文案；
  3. 针对 Codex `blocked` 时 `turn + 1`：在 `crew.ts` 进入 `blocked` 时（或 `resolvePlain` 调用 `hc.keys` 之前），若存在 `rt.occ`，顺手将 `occ.baseline = Math.max(occ.baseline, rt.turn)`（并写 `lastSend`），彻底消除批准后状态瞬变提前解锁的风险，并在 11.6 测试中覆盖 `working → blocked(turn+1) → Yes → idle/null 瞬态 → working → done(turn+2)`。

---

#### 4. `crew message` 与现有 DM 队列、信任标签、Claude `--allowedTools` 及前端重试存在 4 处直接冲突

- **位置**：`docs/design.md:932-938`；对照 `packages/server/src/store/chats.ts:531-535`、`packages/server/src/core/crew.ts:168, 732, 776, 875, 1492`、`packages/server/src/core/prompts.ts:35, 145`、`packages/web/src/components/MessageItem.tsx:169-215`
- **场景与后果**：
  1. **`pendingUserMessages()` 过滤了 `from.kind === 'user'`**：`chats.ts:534` 按 `m.from.kind === 'user'` 过滤待投递消息，`crew.ts` 的重启 `sending→unknown` 恢复、`pump()` 取队头、`tryLease()` 让路检查、`toBot().status.queued` 全部依赖它。按 11.3 入库的 `crew message` 是 `from.kind === 'bot'`，会**永远停在 `queued` 投不出去**。
  2. **复用 `<crew-message>` 标签与 `briefPrompt` 的信任宣言冲突**：现有 `prompts.ts:35` 明确告诉 bot：「`<crew-message>` 里是用户的请求」。11.3 L934 仍用 `<crew-message from="bot:<id>" trust="bot">` 包装 bot→bot 消息，容易让模型沿用「`<crew-message>` 即用户指令」的先验，削弱信任隔离。
  3. **Claude bot 的 `--allowedTools` 未放行 `crew message` 和 `crew whoami`**：`prompts.ts:145` 只放行了 `say` / `pass` / `need`。若不把 `message *` 和 `whoami` 加入 `--allowedTools`（注意 `whoami` 无参数，Claude 规则须写 `Bash(${h}/.crew/bin/crew whoami)` 而非 `whoami *`），Claude bot 在 `default`/`acceptEdits` 模式下每次调用都会弹审批框卡住。
  4. **前端 DM 重试按钮会导致权限提升（`trust: bot` → `trust: user`）**：现有前端 `MessageItem.tsx` 对 `delivery === 'failed' | 'unknown'` 的 DM 消息会显示「重试 / 再发一次」，点击后调用 `POST /api/chats/:id/messages` 以**真实用户身份**重发。如果 bot→bot 消息投递失败后在 DM 里也沿用了这条逻辑，用户误点重试会把一条 `trust=bot` 的不可信消息升级成 `trust=user` 的用户指令！
- **建议**：
  1. 将 `pendingUserMessages` 改为按「存在 `delivery` 且为 `queued`/`sending`」筛选（如 `pendingDeliveries`），`deliverOne` 按 `next.trust === 'bot'` 分支调用独立的 `wrapBotMessage`；
  2. bot→bot 投递改用**独立标签**（例如 `<crew-bot-message chat="dm-<target>" from="bot:<id>" trust="bot">`），不与用户的 `<crew-message>` 混用，同时在 `briefPrompt` 里说明 `<crew-bot-message>` 不是用户指令，并明确 `wrapBotMessage` 里对发送者名字/角色也做 `encLine`；
  3. 明确更新 `agentArgv` 的 Claude `--allowedTools`（加 `crew message *` 与无参的 `crew whoami`）；
  4. 11.3 界面要求明确：DM 里 `from.kind === 'bot'` 的跨会话消息**不提供**「重试/再发一次」按钮（只展示投递状态与失败原因）。

---

### 二、规格遗漏与需明确处（不补齐实现者只能自己猜）

#### 5. `crew whoami` 遗漏多个刷新触发点、离线补写及并发写入顺序

- **位置**：`docs/design.md:942-945`；对照 `packages/server/src/core/crew.ts:311-330, 356-380, 1302-1324, 1342-1359`
- **场景与后果**：
  - 11.4 只列了「bot 启动时、资料变更时、加入/退出群时」写 `~/.crew/whoami/<bot>`，漏掉了：
    1. **修改群标题或群目标**（`PATCH /api/rooms/:id` 未改 `members` 时）；
    2. **删除群**（`DELETE /api/rooms/:id`）；
    3. **同群其他成员改名或被删**（whoami 包含同群成员名字）；
    4. **Server 重启 `adopt()` 接回旧 bot**（不走 `doStart`，旧 bot 执行 `crew whoami` 会报文件不存在）；
    5. **机器离线期间发生变更，机器重连（`pollMachines` `cameBack`）后未补刷**；
    6. **删除 bot 时 `cleanupRemote`（`crew.ts:1320-1324`）未清理 `~/.crew/whoami/<bot>`**。
  - 另外，如果把 `ops.writeText` 同步放在 `PATCH /api/rooms/:id` 等 HTTP 请求里，群里只要有 1 个成员所在远端机器离线，接口就会阻塞到超时或报错；而如果直接异步发 `ops.writeText` 不做按 bot 串行化，连续两次修改会产生乱序覆盖（旧内容覆盖新内容）。
- **建议**：
  - 补全上述 6 个触发/清理时机；
  - 明确写入策略：除 `doStart` 同步写外，其余刷新走**按 bot 串行（单飞重算最新快照）的异步 best-effort**，失败不阻塞 HTTP API，机器 `cameBack` 与 `adopt` 时补刷；
  - 顺带明确 `CREW_CLI_VERSION` 是否升为 3，以及 `adopt()` 接回仍在运行的 P2a bot 时是否顺手重装新版 `crew.sh`（否则已运行的 bot 在重启前执行 `crew whoami` / `crew message` 会报「未知命令」，这与 11.2 L919 写「`BRIEF_VERSION` 不变」和 11.4 L944 改 `briefPrompt` 的升级预期需要对齐）。

---

#### 6. `crew message` 若干边界行为未定义

- **位置**：`docs/design.md:932-937`；对照 `packages/server/src/core/outbox.ts`、`packages/server/src/core/crew.ts:1062-1119`
- **场景与后果**：实现者需要猜以下 5 个点，前后端/测试容易对不上：
  1. **目标 bot 已停止或机器离线**：`crew message` 是照常入库进目标 DM（`delivery: 'queued'`，等用户启动后投递），还是当场拒绝？
  2. **参数格式与校验**：`crew message <botId> <text|->` 的 `<botId>` 校验规则（是否只接受 `BotId`，拒绝带 `dm-` 前缀或 `room-`？正文上限是否同 `crew say` 的 256KB？）；`outbox.ts` 里 `type: message` 必须禁止空正文、禁止 `option:` 头，且 `crew.ts` 只接受 `chat: dm-<botId>`（防 bot 手写 `type: message` 发往群）。
  3. **触发 `hop > 2` 或频率超限时**：被拒的尝试是否计入「每小时 20 条」？20 条/小时是滑动窗口还是整点窗口，重启是否清空？
  4. **群回合中调用 `crew message`**：因为目标 `chat` 是 `dm-<target>` 与 `~/.crew/turn/<bot>` 里的 `room-xxx` 不同，`crew.sh` 不会附带 `turn:` 头；建议明写「群回合里发 `crew message` 不计入本回合发言数（若未 `crew say`/`need`，本回合仍算 `passed`）」。
  5. **跨 bot 消息发往已删除的目标 bot**：与「目标不存在」一样移到 `rejected/` 并在发送者 DM 发 notice。
- **建议**：在 11.3 用 3–4 行补齐上述边界语义。

---

#### 7. ⌘K 搜索：跳转超过 2000 条会白拉 10 页渲染 2000 条 DOM；接口细节待补齐

- **位置**：`docs/design.md:950-956`；对照 `packages/server/src/store/chats.ts:477, 560-589`、`packages/web/src/context/CrewContext.tsx:248-305`
- **场景与后果**：
  1. **超远消息的无效翻页与渲染卡顿**：`chats.ts:477` 的 `seq` 严格递增且无删除空洞，`Chat` 已有 `lastSeq`，`SearchHit` 也有 `seq`。按 11.5 L954「从尾部往前翻页每页 200 条、最多 10 页，更早的提示『太久远，先打开会话往上翻』」，如果点击一条 5000 条之前的命中，前端会**白发 10 次 HTTP 请求、把 2000 条未做虚拟列表的消息全部塞进 DOM**，卡完之后才弹「太久远」；同时，跳转到未加载的会话时，翻页循环还会和 `ChatView` 的自动 `loadChatInitial(limit: 50)` 竞态。
  2. **API 细节未定**：
     - `q` 仅含空白字符是否先 `trim()` 再判空返回 400 `VALIDATION`？
     - `limit` 的默认值是多少，只限制 `messages` 还是也限制 `chats`？
     - `chats` 匹配是否同样大小写不敏感？`ChatStore` 本身只存 `members: botId[]` 不存 bot 名字，需在 `Crew` 层联合 `BotStore` 查成员名字（是否也匹配 `botId`？）。
     - `snippet` 按「前后约 60 字」截取时，按 UTF-16 `slice` 可能截断 emoji 代理对，且原文含多行换行会撑坏搜索下拉列表。
- **建议**：
  1. 11.5 跳转增加前置估算：若目标会话已知道 `lastSeq` 且 `lastSeq - hit.seq >= 2000`（且目标 `seq` 不在已加载窗口内），直接切换到该会话加载最新页并提示「太久远，请往上翻查看」，避免白拉 10 页；并让「跳到指定 seq」接管首屏加载，避免与 `loadChatInitial` 并发；
  2. 明确 `q` 做 `trim()` 后校验 1–100 字符、`limit` 默认 20 且作用于 `messages`（`chats` 最多返回如 20 条）、`chats` 同样大小写不敏感匹配、`snippet` 按 Unicode code point 截取并把换行折叠为空格。

---

需先修改

## 第二稿：codex

全程只读，未修改任何文件。以下核对的是第一轮 **codex 的 12 条问题**；“已解决”指第二稿已补齐规格。

| 第一轮问题 | 结果 | 第二稿核对 |
|---|---|---|
| 1. 来源提示冲突、缺升级门槛 | 已解决 | 11.2 设置 v3 门槛；11.4 改用独立的 `<crew-relay>` 和来源规则。 |
| 2. 同一占用混入多条投递，hop 无法归属 | 已解决 | 11.4 明确转发独占，期间用户 DM、群租约排队。 |
| 3. 结束、重启、迟到拉取导致 hop 丢失 | **未解决** | 持久化记录和正常结束屏障已补齐；仍缺重启恢复与超时后的上下文退休规则，见下文 1、2。 |
| 4. 存储、调度、恢复缺统一分类 | 已解决 | 明确持久化 `relay/delivery`，并统一 `pendingDeliveries` 的主要调用路径；普通 say 不投递。 |
| 5. 去重、hop、限流顺序及重启计数 | 已解决 | 明确先去重、滚动 60 分钟、从持久化消息计数。归档产生的新问题见下文 4。 |
| 6. outbox 沙箱授权过宽 | 已解决 | 仅放开自己的目录，并明确同系统用户的信任边界。 |
| 7. Claude 新命令缺免审批规则 | 已解决 | 补齐 message 和无参数 whoami 的精确规则，旧终端通过重启升级。 |
| 8. 相对按键签名与复核解析器不一致 | 已解决 | 上下文保存 agent；建卡、复核统一解析器；签名包含光标。 |
| 9. 审批命令只展示一行、字段名错误 | 已解决 | 完整命令块、不完整标注、风险扫描及 `explanation` 均明确。 |
| 10. whoami 刷新遗漏依赖 | 已解决 | 补齐依赖变化、离线脏标记、重连及 adopt 刷新。 |
| 11. whoami 原地覆盖及并发乱序 | 已解决 | 每 bot 串行快照、临时文件加 rename。 |
| 12. 搜索跳转与滚动、已读竞态 | 已解决 | 明确跳转状态、接管加载、暂停滚动与已读、取消旧跳转。 |

第二稿仍有以下需要先补齐的正确性问题。

1. **[高] 重启后没有恢复转发独占及标记清理流程。**

   **位置：**[11.4 投递与记录](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:963)；对照 [adopt](/Users/zhengxiwan/ide-workspace/icrew/packages/server/src/core/crew.ts:1342)、[pump](/Users/zhengxiwan/ide-workspace/icrew/packages/server/src/core/crew.ts:728)。

   **场景：**B 正在处理 hop=2 的转发，Server 重启。转发记录和远端标记仍在，但现有 adopt 只恢复普通 `Occupancy`，不恢复租约及负责结束后清标记的执行流程。若此时有用户 DM，普通投递路径允许在 working、有占用时发送。

   **后果：**重启后失去独占；用户任务与转发任务混在一起。即使没有新消息，执行结束后也没有流程清掉 relay 标记，后续用户任务发出的 message 仍可能继承旧 hop，被错误拒绝。仅把 sending 改为 unknown 不能解决，成功发送后消息通常已经是 delivered。

   **建议：**持久化“当前活动转发”的终端、baseline、relayId 和生命周期状态；adopt 在 kick 前恢复独占，确认执行结束并完成屏障、清标记后才开放调度。明确历史记录重启后仍可查询，避免与“查不到记录（重启前的）”的措辞冲突。

2. **[高] 超时不能照搬群回合的清标记、释放租约。**

   **位置：**[11.4 第 4 步](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:967)；对照 [waitTurnEnd](/Users/zhengxiwan/ide-workspace/icrew/packages/server/src/core/crew.ts:958)、[群回合超时及 finally](/Users/zhengxiwan/ide-workspace/icrew/packages/server/src/core/rooms.ts:489)。

   **场景：**B 处理 hop=2 的转发超过 20 分钟。现有超时只结束等待，bot 可以继续工作；群回合随后清标记、释放租约。此时拉取屏障只能收集已经写出的文件，不能阻止 bot 之后继续写。

   **后果：**B 在超时后执行 `crew message` 时已无 relay 标记，按 11.4 入库规则变成 hop=1，本应拒绝的第三跳被接受；排队的用户 DM 也可能在原任务仍执行时插入。

   **建议：**超时只改变等待结果，不退休来源上下文；保留独占和标记直到执行真正结束，再屏障清理。若选择终止任务，必须确认终端停止后再清理，不能以一次屏障代替停止确认。

3. **[中] BRIEF_VERSION 升到 3 会误禁用已有 v2 bot 的群聊能力。**

   **位置：**[11.2](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:907)；对照 [roomsEnabled](/Users/zhengxiwan/ide-workspace/icrew/packages/server/src/core/crew.ts:1470)、[群成员准入](/Users/zhengxiwan/ide-workspace/icrew/packages/server/src/core/crew.ts:406)。

   **场景：**按第二稿将 `BRIEF_VERSION` 从 2 提升为 3。现有 `roomsEnabled` 直接比较这个最新版本常量，尚未重启的 v2 bot 随即被判为不支持群聊。

   **后果：**已经具备群聊协议的 bot 无法加入新群，接口及界面也会错误报告其群聊能力需要升级。第二稿本来只要求旧 bot 禁止互发消息，却连带关闭了已有能力。

   **建议：**按功能固定最低协议版本：群聊要求 ≥2，relay 要求 ≥3；最新握手版本单独维护。

4. **[中] 接收方会话归档会丢掉发送方限流及去重依据。**

   **位置：**[11.4 入库步骤 1、4 与删除规则](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:951)；对照 [archive](/Users/zhengxiwan/ide-workspace/icrew/packages/server/src/store/chats.ts:518)、[消息加载](/Users/zhengxiwan/ide-workspace/icrew/packages/server/src/store/chats.ts:94)。

   **场景：**A 在一小时内向 B 发了 20 条消息，随后 B 被删除。消息只存在 B 的 DM；现有 archive 将整个会话移走并从内存删除，启动时也不加载归档 DM 的消息。

   **后果：**按现有消息存储查询，A 的这 20 条记录从限流统计中消失，可以继续向 C 发送。若某条已入库消息因源文件删除失败再次被读取，也无法先找到成功记录，会落入“目标已删除”的拒绝流程。

   **建议：**补充跨归档的接收索引或持久化账本，保存发送者、botMsgId、接收结果和 Server 入库时间；限流记录至少保留完整 60 分钟，去重依据不能随目标会话归档消失。

需先修改
## 第二稿：agy


范围：只读核对 `docs/design.md` 第 11 节第二稿（L880–1016），对照第一轮 7 组问题（`docs/reviews/p2b-spec-review.md`）与现有代码（`packages/server/src/core/crew.ts`、`core/rooms.ts`、`store/chats.ts`、`packages/cli/crew.sh`）。

---

### 一、第一轮 7 组问题核对

| 第一轮编号 | 状态 | 说明 |
|---|---|---|
| 1. `crew message` 的 `hop` 判定竞态与 DM 流水线 | **部分解决** | 已改为独占终端「转发回合」+ 持久化转发记录 + 拉取屏障 + `Message.relay.hop`，解决了异步拉取竞态、DM 流水线混用与重启丢 `hop`。**新引入 2 个问题**见下文第 1、2 条（重启/清标记失败后磁盘残留 `relay` 标记永久污染后续用户 DM；在途转发回合内省略 `relay:` 头仍可把 `hop` 重置为 1）。 |
| 2. Codex `--add-dir` 过宽、`crew need` 写 `$TMPDIR`、缺 `ensureDir` | **已解决** | 11.3 已改为 `--add-dir <home>/.crew/outbox/<botId>`、新增 `ops.ensureDir`、`crew need` 临时文件移入 `$dir/.tmp-opts.XXXXXXXX`、已存在目录不 chmod。 |
| 3. Codex 审批解析与 `blocked` 时 `turn+1` | **基本解决** | 独立解析器、光标下标进 `signature`、`explanation` + 多行命令块 + 截断标注 + `riskTags` + `DONT_ASK`、`BlockedContext`/`Entry` 存 `agent`、`auth` 分 agent 文案均已补齐。**遗留 1 个事件乱序边界**见下文第 4 条（`status(blocked)` 先于 `turn(+1)` 到达时 `occ.baseline` 未推进）。 |
| 4. `pendingUserMessages`、`<crew-message>` 冲突、`--allowedTools`、前端禁重试 | **已解决** | 11.4 统一 `pendingDeliveries`、独立标签 `<crew-relay>` + BRIEF v3、11.2 补全 Claude `--allowedTools`（含 `crew message *` 与无参 `crew whoami`）、前端明确不提供重试按钮。 |
| 5. `whoami` 刷新/清理时机、异步串行、版本对齐 | **已解决（但 11.2 引入新回归）** | 11.5 已补全全部依赖触发、单飞串行异步、原子写、`cameBack` 补写、`cleanupRemote` 清理。**但 11.2 将 `BRIEF_VERSION` 升到 3 引发现有 `roomsEnabled` 回归**，见下文第 3 条。 |
| 6. `crew message` 边界行为 | **基本解决** | 离线排队、删 bot 拒绝、群回合不计数、60 分钟从存储计数、去重优先均已明确。仅余 1 个发送失败分支需写清（见下文第 5 条）。 |
| 7. ⌘K 搜索预估、首屏并发与 API 细节 | **已解决** | 11.6 已补齐 `q` trim、`limit`、联查成员名、码点截断与换行折叠、`lastSeq - hit.seq > 2000` 预估、接管首屏加载及暂停吸底/标已读。 |

---

### 二、第二稿新增设计中发现的真实问题（5 条）

#### 1. 转发回合中途 Server 重启（或清标记失败）后，磁盘残留 `relay <relayId>` 会永久污染该 bot 后续的用户 DM 消息

- **位置**：`docs/design.md:953-954, 964-967`；对照 `packages/server/src/core/crew.ts:613, 1342-1359`、`packages/server/src/core/rooms.ts:496`
- **场景**：
  1. 目标 bot B 正在执行一条 `hop = 2` 的转发回合：Server 已将 `{relayId: 'r_1', to: 'botB', hop: 2}` 持久化进 `dm-botB/meta.json`（保留最近 100 条），并把 `relay r_1` 写进 `~/.crew/turn/botB`。
  2. Server 在步骤 4 清标记之前崩溃重启（或者步骤 4 `finally` 清标记时远端机器短暂抖动失败，类似 `rooms.ts:496` 的 `.catch(() => false)`）。
  3. Server 重启后 `adopt()` 接回 bot B 的活终端——`adopt()`（`crew.ts:1342-1359`）不会清空 `~/.crew/turn/botB`（只有 `doStart` 会清）；而 `r_1` 仍在 `dm-botB/meta.json` 里。
  4. 之后**真实用户**在 DM 里让 bot B 发消息给 bot A（普通用户 DM 不会写回合标记），bot B 执行 `crew message botA "…"`。
  5. `crew.sh` 读到磁盘上残留的 `relay r_1`，给这条由用户触发的消息附上 `relay: r_1` → Server 查到持久化记录 `hop = 2` → 算出 `hop = 3 > 2` → **拒绝**。
- **后果**：一旦发生过一次崩溃或清标记失败，该 bot 之后在 DM 里发起的**所有**用户触发 `crew message` 都会被永久挂上旧 `relayId`（`hop=2` 时永久全拒，`hop=1` 时所有正常请求少一次跳数），直到 bot 恰好参加一次群回合或手动重启。
  （群回合标记不会有这个问题，因为群标记按当前内存 `cycleId/turnId` 比对且按 `tchat === chat` 过滤；但 `relay <relayId>` 命中发往任意 bot 的 `crew message`，且转发记录被持久化了 100 条。）
- **建议**：
  1. 在 `adopt()` 接回终端且接回时的 `occ` 解除并完成一次 `flushOutbox` 后，清空 `~/.crew/turn/<bot>`；
  2. 更关键：在 `deliverOne` 投递**用户 DM**（`from.kind === 'user'`）之前，若上次清标记失败或尚未确认干净（如维护 `rt.turnMarkerDirty`，写标记时置 `true`，`setTurnMarker(null)` 成功才置 `false`，`adopt()` 默认 `true`），先清掉 `~/.crew/turn/<bot>` 再发用户消息（失败则视同临时错误或记录日志），彻底阻断残留 `relay` 标记污染后续用户回合。

---

#### 2. 在途转发回合内，11.4 L953 仍信任「无 `relay` 头 → `hop = 1`」，与 L944「跳数不可伪造」矛盾

- **位置**：`docs/design.md:944, 953-954, 967`
- **场景**：
  - Bot B 正在执行一条 `hop = 2` 的转发回合（Server 独占着 bot B 终端，直到执行结束并完成拉取屏障）。
  - 如果 bot B 被外部内容提示注入（或手写文件），直接往自己可写的 `~/.crew/outbox/botB/<id>.msg` 写入一条 `type: message` 但**省略 `relay:` 头**的文件（或直接删掉 `~/.crew/turn/botB` 再调 `crew message`）。
  - 按 11.4 L953「没有 `relay` 头 → `hop = 1`」，Server 即使此刻正拿着 bot B 的 `hop = 2` 转发回合上下文，也会放行并记成 `hop = 1`。
- **后果**：无法兑现 L944「跳数不可伪造」，提示注入下仍可绕过 `hop > 2` 限制形成循环。
- **建议**：在 11.4 入库第 3 步补一条服务端强约束：若发送者此刻正处于进行中的转发回合（从写标记起直到步骤 4 拉取屏障结束前，内存记 `activeRelay.hop`），最终跳数取 `max(有头时的 记录.hop + 1 或 1, activeRelay.hop + 1)`。这样在途期间省略/删除标记也无法把跳数降回 1；迟到/重启后才写出的消息仍由磁盘 `relay` 标记 + 持久化转发记录兜底。

---

#### 3. 11.2 把 `BRIEF_VERSION` 升为 3，会直接导致现有 `briefVersion === 2` 的 P2a 存活 bot 的 `roomsEnabled` 变成 `false`

- **位置**：`docs/design.md:907-909`；对照 `packages/server/src/core/crew.ts:1470-1472`、`packages/server/src/core/prompts.ts:8`
- **场景**：
  - 现有 `crew.ts:1470-1472` 的实现是：
    ```ts
    private roomsEnabled(b: StoredBot): boolean {
      return (b.briefVersion ?? 0) >= BRIEF_VERSION;
    }
    ```
  - 11.2 L907 把 `BRIEF_VERSION` 从 `2` 改为 `3`，L909 写「`toBot` 加 `relayEnabled`（同 `roomsEnabled` 的做法）」。
- **后果**：如果实现者直接把 `BRIEF_VERSION` 改成 3 而不拆分阈值，所有线上已运行、本来已经支持群聊的 P2a bot（`briefVersion === 2`）在 Server 升级重启后，`roomsEnabled` 会突然退化成 `false`，无法被加入新群或编辑进群（API 报 409 `BOT_OUTDATED`），前端误提示「重启以启用群聊」。
- **建议**：11.2 明确拆分版本门槛常量：`ROOMS_BRIEF_VERSION = 2`（`roomsEnabled = briefVersion >= 2`），`RELAY_BRIEF_VERSION = 3`（`relayEnabled = briefVersion >= 3`），当前握手写入 `BRIEF_VERSION = 3`。

---

#### 4. Codex 进入 `blocked` 时若 `hc` 先发 `status(blocked)` 再发 `turn(+1)`，11.3 的 `occ.baseline` 推进会失效

- **位置**：`docs/design.md:926-927`；对照 `packages/server/src/core/crew.ts:1156-1165, 1185-1219`
- **场景**：
  - 11.3 L926 规定：「进入 `blocked` 时如果有占用，`occ.baseline = max(baseline, rt.turn)` 并写 `lastSend`」。
  - 在 `crew.ts` 中，`status` 与 `turn` 是两个独立事件（分别走 `onStatus` 和 `onHcEvent('turn')`）。如果 `hc` 先发 `status(blocked)`、几毫秒后再发 `turn(+1)`（类似 Claude 实测中 `status(done)` 先于 `turn(done)` 到达）：
    1. `onStatus('blocked')` 执行时 `rt.turn` 还没 +1，`occ.baseline = max(5, 5)` 没变；
    2. 随后 `turn(6)` 到达，`rt.turn` 变成 6，但 `occ.baseline` 仍是 5；
    3. 用户批准后若状态短暂经过 `idle`/`null`（或重连快照清了 `rt.turnState`），`checkOcc` 依然看到 `rt.turn(6) > occ.baseline(5)` 而提前释放占用。
- **后果**：依赖事件顺序，遇到 `status` 先于 `turn` 到达的时序仍会触发提前释放。
- **建议**：11.3 L926 改为两处都推进（与事件顺序无关）：**进入 `blocked` 时**，以及**处于 `blocked` 状态期间（或 `turn` 事件自身 `state === 'blocked'`）收到 `turn` 事件时**，若有占用均执行 `occ.baseline = max(occ.baseline, rt.turn)` 并写 `lastSend`。

---

#### 5. 转发回合步骤 3 发送明确失败的收尾路径 & `hop === 2` 提示文案需补明

- **位置**：`docs/design.md:963-968`；对照 `packages/server/src/core/crew.ts:781-797, 947-955`
- **场景与后果**：
  1. 11.4 L966–968 未写明步骤 3 `hc.send` 明确失败（`blocked` / `unavailable` / `status_mismatch` → 退回 `queued` + `retryLater`；`finished` / `not_found` → `failed` + `markStopped`）时必须**跳过步骤 4**、直接释放占用/清标记/释放终端（只有 `sent` 和 `unknown` 才进入步骤 4 等结束与拉取屏障），否则实现者按 L967 顺序写容易在 `send` 失败后白等 60 秒或 20 分钟。
  2. L966 写 `<crew-relay>` 带「可再回复的次数」，当 `hop === 2` 时可再回复次数为 0，应明确要求提示词直接告诉 bot「已达转发上限，不要再执行 `crew message`；如需反馈请用 `crew say dm-<自己>` 告知用户」，避免 bot 盲目再发一次 `crew message` 触发不必要的拒收 notice。

---

需先修改

## 第三稿：codex

全程只读，未修改文件。仅核对「第二稿：codex」新增的 4 条及对应修改。

1. **未解决：重启恢复仍可能使用过期 baseline。**  
   [第 981 行](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:981) 已规定恢复独占、屏障和清标记，但恢复使用账本里的 baseline；[第 973 行](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:973) 只规定保存发送前的值。审批进入 blocked 后，第 928 行会推进占用 baseline，却只要求写 `lastSend`。此后重启，若采用账本旧值，批准后短暂 idle/null 仍可能提前结束转发。**缺：baseline 更新同步持久化到活动转发记录，或恢复时合并同终端的最新 `lastSend.baseline`。**

2. **未解决：取消 20 分钟超时正确，但断线仍被当作执行结束。**  
   [第 978 行](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:978) 仍把“机器断线”列为真正结束条件；断线时远端 bot 可以继续执行，拉取屏障也可能失败。若据此清标记、写 done、释放独占，重连后仍可能丢失原任务的来源上下文。**缺：断线及屏障失败时保留 active、独占和标记；重连确认执行结束且屏障成功后再退休上下文。**

3. **已解决：v2 bot 群聊能力不会随最新握手版本升级而关闭。**  
   [第 908 行](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:908) 已拆分 `ROOMS_MIN_BRIEF = 2`、`RELAY_MIN_BRIEF = 3`。无缺项。

4. **未解决：归档问题已修复，但新账本仍有两处正确性缺口。**  
   [第 963–966 行附近](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:963) 将账本独立于会话，解决了归档丢计数和去重依据的问题；但：
   
   - “同一个临界区”不能保证账本与会话消息跨文件的崩溃一致性。只落盘其中一份就崩溃，可能导致重读被去重但消息不存在，或消息已投递却再次接收。**缺：明确写入顺序及启动时补全、对账的恢复规则。**
   - 启动只保留最近 7 天记录，会删除仍未完成的 active，以及删除失败、超过 7 天才重读的 outbox 对应去重记录。**缺：active 不按年龄淘汰；去重记录的保留期限必须与源文件可重试期限配套。**

需先修改
## 第三稿：agy


范围：仅核对第二轮提出的 5 条问题是否在 `docs/design.md` 第 11 节第三稿（L880–1035）中解决，以及这些改动本身是否引入新的正确性问题。

---

### 逐条核对

1. **第二轮 #1（转发回合重启或清标记失败后，残留 `relay` 标记永久污染后续用户 DM）**：**已解决**
   - 11.4 L981–984 新增两层保障：账本里 `state: active` 的转发回合在 `adopt()` 接回终端时于 `kick` 之前恢复独占并走完「等结束 → 拉取屏障 → 清标记 → done」（终端已换/已死也走清理收尾）；同时对每个 bot 维护「标记可能残留」标志（写标记置上、清标记成功放下、`adopt()` 默认置上），投递非转发工作前先清标记（失败按临时错误重试），阻断了旧 `relayId` 污染后续用户 DM。

2. **第二轮 #2（在途转发回合内省略 `relay:` 头可绕过 `hop`）**：**已解决**
   - 11.4 L957–958 明确规定：若发送者此刻存在进行中的转发回合（写标记到收尾结束前），最终跳数至少为 `进行中.hop + 1`，在途省略 `relay` 头或删除标记文件均无法降回 1；11.7 L1022 已补对应测试。

3. **第二轮 #3（`BRIEF_VERSION = 3` 导致存量 v2 bot 的 `roomsEnabled` 退化为 `false`）**：**已解决**
   - 11.2 L908–909 明确拆分为 `ROOMS_MIN_BRIEF = 2`（`roomsEnabled`）与 `RELAY_MIN_BRIEF = 3`（`relayEnabled`），v2 存量 bot 仍可正常进群；11.7 L1024 已补对应测试。

4. **第二轮 #4（Codex `blocked` 时 `status` 先于 `turn(+1)` 到达导致 `occ.baseline` 未推进）**：**已解决**
   - 11.3 L928–929 明确「收到 blocked 状态时」与「状态为 blocked 期间（或 turn 事件自带 `state: blocked`）收到 turn 事件时」两处均推进 `occ.baseline = max(baseline, rt.turn)` 并写 `lastSend`，不再依赖事件到达顺序。

5. **第二轮 #5（转发回合步骤 3 明确失败分支 & `hop === 2` 提示文案）**：**已解决**
   - 11.4 L976–977 明确 `hop = 2` 时提示词直接告知不要再执行 `crew message`；发送明确失败（`blocked`/`unavailable`/`status_mismatch`/`finished`/`not_found`）跳过第 4 步，直接清标记、释放终端并写账本 `done`。

---

### 对第三稿新增改动的复核

- **转发账本 `relays.jsonl` 与重启恢复（L963–966, L981–984）**：状态闭环完整，未发现新阻塞性问题。
  - 实现时顺手注意一个小顺序（不改规格）：L964 的「消息入库与追加账本」宜先 `appendBot` 再追写 `relays.jsonl`（最后删 outbox 文件），避免写完账本、尚未写进会话就崩溃时，重启重读 outbox 被账本去重直接丢消息；若先入库后崩溃，重启重读会先命中会话的 `(botId, botMsgId)` 去重，不会出现重复消息。
- **取消转发回合 20 分钟超时（L978–979）**：与 10.5 全部解除条件（`turn`/打断/`error`/`gone`/60 秒安静）配合无死锁风险，逻辑自洽。

---

可以开工

## 第四稿：codex

1. **重启 baseline：已解决，无缺项。** [第 968 行](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:968) 要求推进 baseline 时追加账本更新；[第 988 行](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:988) 恢复时取账本与同终端 `lastSend.baseline` 的较大值，补齐了第三轮指出的恢复缺口。

2. **断线不算结束：已解决，无缺项。** [第 984–985 行附近](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:984) 明确断线保留 active、独占和标记；屏障或清标记失败继续保留并重试。重启遇到离线机器也按此处理。

3. **账本一致性与保留期：未解决，仍缺归档竞态的处理。** [第 965–970 行附近](/Users/zhengxiwan/ide-workspace/icrew/docs/design.md:965) 已补写入顺序、启动对账、active 永久保留和 outbox 的 30 天截止。但若消息 fsync 后、接收账本 fsync 前，目标会话被并发归档，随后崩溃，启动仅扫描“已加载会话”便无法补回该接收记录，限流计数仍会遗漏。**缺：明确阻止会话在两次 fsync 之间归档，或让启动对账覆盖归档会话。** 这是此次一致性修补仍留下的缺口。

需先修改
处理：两次 fsync 放进目标会话的串行写锁，归档拿同一把锁（第 11.4 节「转发账本」）。范围很窄，不再开一轮。
