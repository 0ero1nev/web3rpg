# M5.2 — 统一聊天架构实施报告

实施日期：2026-12-04。范围是钱包结果页内嵌聊天、独立分屏聊天、现有 SQLite 会话与真实工具活动 SSE。保留 OpenAI Responses API、LangGraph 工作流、中央 Tool Registry 和原有非流式 Agent API。

## 架构变化

```text
结果页 /result/[wallet] ── InlineAgentChat ─┐
                                              ├─ PersistentWalletChat ─ useChatStore
分屏页 /copilot/[wallet] ──────────────────────┘                        │
                                                                       ├─ 同源 /api/v1/chat/sessions/* 代理
                                                                       ├─ 创建/列表/详情/删除会话
                                                                       └─ POST 消息 SSE ─ FastAPI ─ LangGraph/Responses API
                                                                                                  │
                                                                                           ChatHistoryStore (SQLite)

分屏左栏 ─ WalletReportPanel ─ PersonaResultView + TradingProfileView
```

`components/copilot/AgentChat.tsx` 现为兼容包装组件。`InlineAgentChat` 与分屏页共享 `PersistentWalletChat` 和唯一的 Zustand `useChatStore`；内嵌模式只改变布局，不再调用进程内 `/api/v1/agent/chat`。该旧路由及其 `ChatSessions` 依赖保留给已有非流式调用；没有删除或迁移旧路由的 API 契约。旧进程内 session ID 没有持久化记录，无法可靠映射成 SQLite session ID；新界面从已有 SQLite 会话列表恢复，或创建新会话。

## 统一会话流程与 API

两个入口执行相同流程：按 `walletAddress` 初始化 store → 带浏览器保存的 `X-Chat-Owner` 查询会话列表 → 读取该钱包上次选中的 session ID 与详情，或新建 session → 通过同一个 POST SSE 端点发送消息 → 成功完成后保存的消息和工具事件可再次读取。切换会话读取服务器详情；切换钱包会取消正在进行的流并清空上一钱包的可见状态。服务器按 `sessionId + wallet + owner_hash` 读取和写入，会话在 Agent 重启后从 SQLite 的 `turns_json` 恢复多轮模型上下文。

**没有新增 Chat API。** 两个入口都复用：

| 操作 | 现有 API |
| --- | --- |
| 创建 | `POST /api/v1/chat/sessions` |
| 列表 | `GET /api/v1/chat/sessions?walletAddress=...` |
| 恢复 | `GET /api/v1/chat/sessions/{sessionId}?walletAddress=...` |
| 删除 | `DELETE /api/v1/chat/sessions/{sessionId}?walletAddress=...` |
| 发消息与工具活动 | `POST /api/v1/chat/sessions/{sessionId}/messages/stream?walletAddress=...` |

会话服务、SSE 代理、Responses API 循环、工具定义和执行逻辑均未复制。`message.started`、`tool.started`、`tool.completed`、`tool.failed`、`message.completed` 和 `error` 仍来自现有后端流。前端按真实 `callId` 关联工具活动，历史消息从 SQLite 还原 `toolEvents`。若 SSE 在完成前失败，store 重新读取服务器会话详情，清除未提交的乐观消息；详情请求也失败时才回退本地未完成消息。

## 完整报告复用

分屏左栏的 `WalletReportPanel` 直接渲染 `PersonaResultView` 与 `TradingProfileView`，与正式钱包结果页使用同一套人格故事、证据、13 项交易画像、指标状态和数据质量说明。`partialHistory` 从结果缓存传入并在左栏提示；`TradingProfileView` 自身展示 `partial`/`unavailable` 与方法说明。没有重算指标或再次触发钱包分析。分屏禁用人格故事的自动弹层，避免首次打开时覆盖聊天；用户仍可从报告中主动打开故事。

分屏仍读取按钱包保存的本地分析快照；无快照时引导返回结果页。快照允许过期，报告时间可能与随后 Agent 的新工具分析不一致。这是现有缓存策略，不能把两次结果声称为同一次分析。

## SQLite 位置与持久性验证

默认 `CHAT_DB_PATH=data/chat.sqlite3` 现在相对 `agent-service/` 应用目录解析，不再随进程当前工作目录变化；原有 `agent-service/data/chat.sqlite3` 路径保持一致，未删除或覆盖现有会话。配置绝对路径仍可覆盖默认值。测试覆盖了数据库初始化、按 Owner/钱包隔离、创建、消息保存、重启后恢复、多轮上下文、真实工具事件与 `callId`、相对路径跨工作目录稳定。

**部署条件：** 当前仓库没有 Agent 服务的持久化卷部署配置，因此仅靠默认路径不能保证重新部署后数据仍在。生产环境需将 `CHAT_DB_PATH` 设为已挂载持久化卷上的绝对路径；示例已写入 `agent-service/.env.example`。现有进程内会话忙碌锁只覆盖单个 Agent 实例；多副本需要共享存储和跨实例并发控制，不能仅共享 SQLite 文件就认定安全。

## 本次改动文件

| 文件 | 改动 |
| --- | --- |
| `components/copilot/PersistentWalletChat.tsx`、`AgentChat.tsx`、`copilot-pokemon.css` | 同一持久化聊天面板供内嵌和分屏布局使用；移除内嵌本地会话实现。 |
| `app/result/[wallet]/page.tsx`、`components/WalletRpg.tsx` | 向内嵌聊天传入当前钱包的交易画像数据。 |
| `app/copilot/[wallet]/page.tsx`、`components/copilot/WalletReportPanel.tsx`、`components/PersonaResultView.tsx` | 传递部分历史标志；分屏复用完整报告并控制故事自动弹层。 |
| `lib/chat/sessionStore.ts` | 流失败时从服务器恢复权威消息历史。 |
| `agent-service/app/core/chat_history.py`、`agent-service/.env.example` | 固定默认数据库位置并说明持久化卷配置。 |
| `components/copilot/UnifiedChat.test.tsx`、`PersistentWalletChat.test.tsx`、`lib/chat/sessionStore.test.ts`、`agent-service/tests/test_conversations.py`、`scripts/test-style-loader.mjs` | 入口、报告、工具事件、会话隔离、失败恢复及 SQLite 回归测试。 |

## 验证结果

| 检查 | 结果 |
| --- | --- |
| Agent Python 全量测试：`.venv/bin/python -m pytest -q` | 49 passed。 |
| 前端 Node 测试：`node --import tsx --import ./scripts/test-style-loader.mjs --import ./scripts/server-only-validation-loader.mjs --test lib/**/*.test.ts lib/**/*.test.tsx components/**/*.test.tsx` | 180 passed。 |
| `npx tsc --noEmit` | 通过。 |
| 改动核心文件的 ESLint | 通过。 |
| `npm run build` | 通过。 |
| 仓库全量 `npm run lint` | 未通过：6 处既有错误，位于结果页与 `WalletRpg` 的既有 effect、三个未改动脚本；本次改动文件没有新增 ESLint 错误。 |

自动化测试使用模拟模型/网络和本地 SQLite；未在真实浏览器与生产反向代理上完成端到端流测试。

## 已知限制

- 浏览器生成的 `X-Chat-Owner` 是匿名访问凭据，不证明钱包归属；清除浏览器存储或换设备后无法自动找回旧历史。
- 模型上下文只恢复最近六轮，历史列表仍显示全部已保存消息；会话列表最多返回 100 项。
- SSE 没有消息幂等 ID 或断线续传；答案已写库但完成帧丢失时，前端会重新读取服务器历史，但用户再次提交相同问题仍可能重复执行。
- 旧内存会话不能自动迁移；兼容非流式 API 保留，其 session ID 不属于 SQLite 历史列表。
- 单机 SQLite 与进程内忙碌锁尚不支持多 Agent 副本安全并发；生产卷、备份和代理流缓冲仍需部署验证。
- 本次测试确认组件输出和协议处理；平板/手机的实际交互、滚动及长对话布局仍需浏览器验收。

下一步建议：在目标部署环境配置持久化卷，随后用真实浏览器分别从结果页和分屏页打开同一钱包，验证会话切换、刷新恢复及 SSE 在实际代理后的传输。
