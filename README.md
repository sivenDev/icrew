# Crew

**像聊天一样指挥 Agent，像团队一样交付工作。**

Crew 把运行在 [herdr-core](https://herdr.dev)（`hc`）里的编程 Agent（Claude Code、Codex……）变成有名字的 bot：

- **单聊**：和一个 bot 直接对话，它在自己的目录里真正干活，用 `crew say` 回报结果。
- **群聊讨论**：拉几个 bot 进群，轮流发言、@提及、没新内容就 `pass`。
- **组队任务**：给队长一个目标，它拆成 DAG、派队员并行执行、评审测试、亲自验收后交付。
- **跨机器**：bot 和队员可以跑在本机，也可以跑在任何 `hc machine` 远程机器上。

Web 优先（手机也能用）。状态：P1（单聊 + 跨机器）开发中，设计见 [docs/design.md](docs/design.md)。

## 开发

需要 Node 26、pnpm 10、herdr-core（`hc`）。

```sh
pnpm install
pnpm dev:fake        # 不需要真的 Agent：FakeHerdr，http://127.0.0.1:7420，token: dev
pnpm test
```

| 包 | 内容 |
|---|---|
| `packages/shared` | 前后端契约：数据模型、API 请求/响应、SSE 事件（zod） |
| `packages/server` | Crew Server：HTTP API、SSE、hc 连接、bot 生命周期、投递、outbox 拉取、审批 |
| `packages/cli` | `crew`：bot 侧 CLI（POSIX sh），由 Server 写到执行机器的 `~/.crew/bin/crew` |
| `packages/web` | Web/PWA 客户端 |

第三方代码声明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
