# P2b 代码交叉评审

前端交付报告（agy）：`docs/reviews/p2b-web-report.md`。

## agy 评审后端 → 处理

| # | 问题 | 处理 |
|---|---|---|
| 1 | `runRelay` 发送明确失败（finished / not_found）时，`markStopped` 排在 `finishRelay` 之后；收尾里的 `pump` 可能把下一条排队消息投进已退出的终端 | 已修：先 `retryLater` / `markStopped`，再收尾 |
| 2 | Codex 权限框没有 `Reason:` 行、命令正文里有 `Reason:` 行时，命令开头会被漏掉（兜底提醒和全段风险标签仍在） | 已修：`Reason:` 只认第一个 `$ ` 行之前的；加测试 |
| 3 | `Message.delivery` 注释过期（relay 消息也有 delivery） | 已改注释 |

## Claude Code 评审前端

范围：`lib/jump.ts`、`lib/search.ts`、`lib/messages.ts`、`MessageItem.tsx`（relay 分支）、`ChatView.tsx`（跳转接入）、`SearchModal.tsx`。

- relay 消息：渲染分支在 user/bot 之前判断，单独 return，**没有**重试/再发按钮；正文走 SafeMarkdown。✅
- 搜索：请求序号 + AbortController 丢弃旧结果；高亮用字符串切分，无 innerHTML。✅
- 跳转：新跳转取消旧跳转；未加载会话由跳转接管首屏并做 W2 补同步；距离 > 2000 直接开最新页并提示；目标不存在、空页、seq 不递减都会终止；定位期间暂停吸底、prepend 补偿、自动已读和滚顶加载。✅
- 没有阻塞问题。

## 安全检查（自动）与真机冒烟发现 → 处理

- Codex 权限框命令可伪造标题/Reason/`$` 行挤掉真命令开头 → 从第一个标题解析、多段时提醒核对、风险标签扫全段。
- 被拒文件放在 Codex 沙箱可写的 outbox 下，bot 可用符号链接让 Server 替它把文件放到沙箱外 → 移到 `~/.crew/rejected/<bot>/`，目标是链接就不移。
- 真机：Codex 先报 blocked、稍后才画提示框 → 建卡时重读几次；仍是 unknown 的卡片定时重读升级。
- 真机：卡片一出现就点被误判作废、且作废后没有新卡片 → 卡片的 statusMs/turn 以 hc 为准；复核作废但仍 blocked 时立即重建卡片。
