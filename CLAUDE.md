# Crew — 开发说明

这个仓库是 **Crew**：像聊天一样指挥 Agent、像团队一样交付工作的系统（单聊、群聊、组队，支持远程 herdr 机器）。
完整设计见 `docs/design.md`，开工前先读。用中文和用户交流。

## 现状

- 设计：`docs/design.md`（经 codex、agy 多轮评审）。P1 单聊规格在第 8 节，P2a 群聊在第 10 节，P2b 第一批在第 11 节，P3a 组队在第 13 节。
- 已完成并上线（本机正式服务）：P1 单聊 + 跨机器；P2a 群聊（轮流发言、@、pass、决策卡片、群内审批）；
  P2b 第一批：Codex bot、`crew message`（bot 互发，转发回合独占终端、最多 2 跳）、`crew whoami`、⌘K 搜索与跳转。评审记录在 `docs/reviews/`。
- 分工：Claude Code 负责 `packages/shared`（前后端契约）、`packages/server`、`packages/cli`；agy 负责 `packages/web`（任务说明在 `docs/tasks/`）。
  流程：设计 → agy、codex 评审 → 实现 → 交叉评审 → 真机冒烟。
- P2b 第二批（接管已运行的 Agent，第 12 节）：已实现但**搁置**，代码在本地分支 `p2b-takeover`，main 不含（原因见第 12 节开头）。
- 下一步：**P3a 组队第一批**（第 13 节，四轮评审定稿，记录 `docs/reviews/p3a-spec-review.md`）：常驻 bot 当队长、临时 worker、计划卡片审批，和 ibot 并存。
  `crew profile update` 不做（见 11.5）；上云放到最后。
- 已定：TypeScript（Server 直接跑 `.ts`，无构建）、Web(PWA) 优先、名字叫 Crew、新仓库 `git@github.com:sivenDev/icrew.git`。

## 常用命令

- `pnpm dev:fake`：用 FakeHerdr 起 Server（http://127.0.0.1:7430，token `dev`，数据在 `.crew/dev-fake/`），界面开发用。7420 是正式服务。
- `pnpm test` / `pnpm typecheck` / `pnpm format`。
- 正式服务（本机）：launchd 用户服务 `dev.crew.server`，`node packages/server/src/main.ts service install|uninstall` 安装/卸载；
  数据 `~/.crew/`，日志 `~/.crew/server.log`（10MB 轮转）；改了 Server 代码后 `launchctl kickstart -k gui/$(id -u)/dev.crew.server` 重启。
  对外经 `tailscale serve`（https://macbook-pro-10.tail8e77af.ts.net，仅 tailnet）。
- `pnpm smoke:real`：真机冒烟，在本机和 agent103 各起一个 `crew-test-*` bot，问答一轮后删除。会花一点 Claude 用量。
  P2b：`node packages/server/scripts/real-smoke-p2b.ts`（本机 Codex + agent103 Claude：沙箱里 crew say、whoami、跨机器 crew message、Codex 审批卡片）。

## 参考

- **ibot**（本机 `/Users/zhengxiwan/ide-workspace/ibot`，Python）：DAG 引擎 `ibotlib/engine.py`、远程镜像 `ibotlib/remote.py`、
  角色 `roles/`、worker 模板 `templates/`、任务面板 `board/`。只读参考，不要在那个仓库里改东西。
- **herdr-bot**（https://github.com/speardragon/herdr-bot，TypeScript，MIT）：群聊轮流发言 `core/src/rooms/cycle.ts`、
  bot 提示词 `core/src/bots/prompts.ts`、审批卡片 `core/src/herdr/blocked-prompt.ts`、实时状态 `core/src/herdr/status-mirror.ts`。
  借鉴思路和结构；直接复制代码要保留 MIT 版权声明。
- **herdr-core**（`hc`，本机 0.1.23）：`hc --help`、`hc <命令> --help`、`hc schema`（JSON API 定义）。远程机器见 `hc machine ls`。

## 规则

- 不在仓库里提交会自动运行的东西（hooks、MCP 配置、写死本机路径的软链）；本机配置放进 `.gitignore` 里的本地文件。
- 测试和试验不要动正在运行的 ibot：不要 `hc send` / `hc kill` 不是自己起的终端（包括 agent103 上的 manager 和面板），
  不要动 `~/.config/herdr-core/templates/ibot-*`。自己起的测试终端用明确的名字（如 `crew-test-*`），用完清掉。
- 提交、push、建远程仓库先问用户。
