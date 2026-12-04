# M5.1 — AI Chat 架构审计

审计日期：2026-12-03。范围是当前工作区的 React/TypeScript 前端、FastAPI Agent、实际路由与测试。**本阶段只写报告，不改业务代码。**当前仓库已存在独立的分屏 Chat v1、SQLite 会话路由和 SSE，因此下文区分“已经实现”“条件成立才可用”与“仍需收敛”。

## 1. 前端架构与组件关系

```text
app/page.tsx                         首页/钱包入口
  → app/result/[wallet]/page.tsx     正式钱包分析结果；POST /api/analyze-wallet
      → PersonaResultView            完整人格结果（含特殊/不可判定状态）
      → TradingProfileView           交易画像
      → InlineAgentChat              旧内嵌 JSON Chat，进程内会话
      → /copilot/[wallet] 链接
  → app/copilot/[wallet]/page.tsx    独立分屏页；读取浏览器分析快照
      → PersistentWalletChat         布局、会话选择、消息和输入的当前宿主
          → WalletReportPanel        左侧简版报告
              → PersonaCard + TradingProfileView
          → useChatStore             Zustand 状态、会话 CRUD、POST SSE
          → ToolActivity             显示后端真实事件
```

主分析页是 `app/result/[wallet]/page.tsx`。它从 URL 取得钱包并验证公钥，先读 `lib/persona/personaResultCache.ts` 的浏览器缓存，未命中时调用 `/api/analyze-wallet`。页面有 `LOADING`、`ERROR`、`DONE` 三态；HTTP 206 被视为部分历史并向用户提示，网络异常进入错误态。`components/PersonaResultView.tsx` 是完整的人格报告渲染链，`components/TradingProfileView.tsx` 显示 13 项交易画像；它们是最直接的现有报告复用点。

现有分屏页是 `app/copilot/[wallet]/page.tsx`。它只读 `localStorage` 中按钱包区分的 `PersonaResult` 与 `TradingProfiles`，并以 `allowExpired: true` 接受过期快照；无快照时显示返回结果页的入口，**不会自动重新分析**。它的 `WalletReportPanel` 复用 `PersonaCard` 和 `TradingProfileView`，但不是完整 `PersonaResultView`，例如结果页的人格故事/特殊状态内容未全部呈现。报告与随后 Agent 工具调用使用的数据也不保证来自同一分析快照。这是 UI 一致性问题，不是聊天上下文混用。

**WalletChatPanel 应由 `components/copilot/PersistentWalletChat.tsx` 的右侧 `.cp-main` 承载**，路由级的 `app/copilot/[wallet]/page.tsx` 继续提供 wallet 与报告快照；复用当前 `ChatHeader`、`ChatInput`、`suggestedQuestions`、`ToolActivity` 与 `useChatStore`。已有右侧聊天区实质上就是待命名的面板，无需创建第二套会话管理。若产品要求“左侧现有完整 Wallet Analysis Report”，应在该宿主的 `WalletReportPanel` 中复用完整 `PersonaResultView`，并处理它弹出的故事层在窄容器内的行为；不能宣称当前左栏已与结果页等价。

布局已经由 `components/copilot/copilot-pokemon.css` 定义：桌面 `.cp-page-layout` 为 55% 报告 / 45% 聊天，两栏各自滚动；`components/copilot/copilot.css` 提供基础网格与聊天组件样式，主题覆盖样式在 `app/layout.tsx` 后导入。≤960px 的平板和手机改为“分析报告 / AI 对话”切换，默认聊天；≤600px 缩小页头与卡片。继续使用 `minmax(0, …)`、独立滚动、`100dvh`、输入框底部安全区及现有宝可梦配色。需在 960px、600px 与横屏短高度验证：基础样式还有 959px/640px 断点，主题覆盖的优先级在这些边界尤其重要。

前端目前只有一个 Zustand store：`lib/chat/sessionStore.ts`。它保存当前 wallet、sessionId、会话列表、消息、发送中状态、活动工具事件与错误；服务器 SQLite 是持久化来源。请求工具有两套：持久化路径通过该 store 的 `api()` 请求同源 `/api/v1/chat/sessions/*`；旧内嵌路径通过 `services/agentApi.ts` 的 `sendAgentMessage()` 请求 `/api/v1/agent/chat`。两者分别经 `lib/agent/chatProxy.ts` 和 `app/api/v1/agent/chat/route.ts` 代理 FastAPI。保留现有错误提示、请求取消、发送禁用和 wallet 变更时的状态清理；但不要把这两套对话历史当作同一会话。

## 2. 当前 Agent 与 Chat API 的实际能力

`agent-service/app/main.py` 注册 `/api/v1/agent/chat`、`/api/v1/agent/research` 和 `/api/v1/chat/sessions`。`app/schemas/agent.py` 的旧 JSON `ChatRequest` 是 `walletAddress`、可选 `sessionId`、`message`；`ChatResponse` 有 `requestId`、`sessionId`、`walletAddress`、`answer`、`analysisUsed`、`toolCalls`、`toolsUsed`、`toolEvents` 以及可选的人格、数据质量、交易画像与限制。新持久化路由分别使用 `CreateSession {walletAddress}`、`MessageInput {content}`，其流不是 `ChatResponse` JSON。

实际执行路径：`agent-service/app/clients/openai_client.py` 调用 OpenAI **Responses API**，传入工具 JSON Schema，解析一轮中的多个 `function_call` 和唯一 `call_id`；`agent-service/app/graph/workflow.py` 的 LangGraph `validate_input → agent → tools → agent` 循环，在工具节点先验证整批参数，再逐个 `REGISTRY.execute`，逐个生成与原 `call_id` 对应的 `function_call_output`，返回模型继续推理，最后 `generate_response`。同一轮多工具调用目前**顺序执行**，后续模型轮次可依据前一轮输出再调用工具。`app/tools/definitions.py` 定义 `analyze_wallet`、`get_trading_profile`、`compare_wallets`、`get_token_info`、`get_token_price`；`app/tools/registry.py` 负责参数验证、钱包约束、超时与分发。`app/core/config.py` 默认限制 4 次工具调用、16 个图步骤、125 秒工具超时、150 秒总请求超时；模型有有限重试。图由 `StateGraph.compile()` 创建，**没有 LangGraph checkpointer**。

| 能力 | 代码核查结论 |
| --- | --- |
| 新建对话 | 持久化 `POST /api/v1/chat/sessions` 插入 SQLite；旧 JSON `/agent/chat` 可在首轮自动生成进程内 session。 |
| 继续现有对话/多轮 | 两条路径都支持，但不是同一存储：持久化流从 SQLite 恢复最多最近 6 轮 Responses 上下文，旧 JSON 路由仅用 `ChatSessions` 内存。 |
| 多个消息/历史列表/恢复 | 持久化路径保存所有成功的 user/assistant 消息和事件，并能列出/恢复；旧 JSON 路径没有历史列表/重启恢复。 |
| 钱包绑定与隔离 | 持久化 SQL 以 `sessionId + wallet + owner_hash` 查找；内存层还校验 wallet。旧 JSON 层按 session UUID 校验 wallet，但没有 Owner 身份。 |
| `toolsUsed` | 两条执行路径都从实际执行的调用名称累计；JSON 响应和 `message.completed` 提供它。 |
| 执行证据 | JSON 响应含实际 `toolEvents`、可选分析/数据质量；SSE 和历史记录存实际 `callId/toolName/status/summary/error`。**不持久化完整工具输出、原始引用或耗时**，不能把这些当成已具备的证据。 |

“钱包绑定”仅表示对话不能改用另一个 wallet 参数；它**不是链上钱包持有权验证**。`compare_wallets` 可按显式第二地址分析另一钱包，但主会话仍绑定第一个地址。

## 3. 会话持久化与隔离

持久化会话在 `agent-service/app/core/chat_history.py` 的本地 **SQLite** `conversations` 表，列为 `id, wallet, owner_hash, title, created_at, updated_at, messages_json, turns_json`；默认 `CHAT_DB_PATH=data/chat.sqlite3`（相对 Agent 进程工作目录）。`app/main.py` 启动时创建 store。成功回复由 `app/api/routes/conversations.py` 写入消息与最多六轮的 Responses 上下文。`ChatSessions` 仍是进程内的忙碌锁和短时上下文容器：30 分钟空闲超时、最多 500 条内存记录；持久化流每次按数据库 `turns` 恢复，重启后可继续。PostgreSQL、LangGraph checkpoint 及其他远端存储**均未用于该 Chat**。

| 问题 | 当前答案 |
| --- | --- |
| 浏览器刷新后能恢复吗？ | 独立 `/copilot/[wallet]` 可以：浏览器保存 `X-Chat-Owner` 随机 token 和每钱包最后 sessionId，重新列出并读取 SQLite。旧内嵌 Chat 不行。 |
| Agent 服务重启后能恢复吗？ | 独立 Chat 在**同一持久化 SQLite 文件仍存在**时可以；旧 `/agent/chat` 不行。容器临时盘、不同工作目录或多副本不保证。 |
| 可列出/恢复/删除历史吗？ | 持久化 API 已实现，按 Owner 与 wallet 过滤，列表最多 100 条；详情可还原所有保存的消息，模型上下文仅最近六轮。 |
| 不同钱包会串上下文吗？ | 持久化查询和内存 `begin` 校验 wallet，正常路径不会；前端切换 wallet 会中止旧流并重置 store。匿名 Owner token 是 bearer 凭据，获得该 token 的人可访问其对应钱包历史。 |

最低持久化工作量：**无需新建 Session/Message 表或第二个 store**。先确保 `CHAT_DB_PATH` 位于持久化卷，明确单实例部署约束；若需要多 Agent 副本，再评估共享数据库和跨实例单会话锁。当前前端 Owner token 由 `localStorage` 生成，不等于账号登录；清理浏览器存储后旧历史无法找回。若要账号级历史，必须先决定真实身份与钱包授权方式，再迁移 Owner 绑定，不能仅靠传入钱包地址。

## 4. Tool Activity：现状与缺口

真实事件采集点已在 `graph/workflow.py` 的工具节点：模型请求在 `openai_client.py` 被解析为 `ToolCall`；工具开始时写 `running` 并调用 `event_sink`；完成或可控失败时写 `completed/failed`；最终答案在图的 `generate_response` 中形成，流路由发 `message.completed`。`call_id` 贯穿模型请求、工具结果和前端 `callId`。`app/api/routes/conversations.py` 将 sink 事件放入 `asyncio.Queue`，以 SSE 顺序发出，并在完成时把事件写入 SQLite。前端 `components/copilot/ChatUiParts.tsx` 按 `callId` 合并显示最后状态，使用后端事件而不是计时器伪造工具调用。

限制：目前**没有**单独的 `tool.requested` 事件；验证整批调用发生在 `tool.started` 之前，未知工具、参数无效或超过总调用上限直接导致流级 `error`，不会生成该工具的 `tool.failed`。工具节点只捕获 `AnalyzerClientError`、`TimeoutError`、`MarketDataError` 生成失败事件，其他异常也会结束为流级错误。`message.completed` 只包含最终整段回答，**不流式输出模型 token**；`tool.completed` 只说明状态，不含工具结果证据，历史记录同样只存事件摘要。旧结果页的 `components/copilot/ChatParts.tsx` 在等待时显示通用“正在等待”，结束后根据 `toolCalls/toolsUsed` 显示汇总，并不是实时工具活动。

最小后续改动：以持久化 SSE 路径作为唯一正式聊天入口；若产品需要“请求已发出”状态，在模型解析到合法 `function_call` 后发一个有 `callId` 的 `tool.requested` 或 `pending`，在开始执行时再发 `tool.started`。给可安全展示的执行证据定义白名单字段，按 `callId` 持久化；不要把原始钱包交易或完整工具 JSON 直接塞进 UI。对验证失败与预算上限保持明确流级错误，或显式设计 `tool.failed` 语义，但绝不由前端猜测事件。

## 5. SSE 可行性与事件契约

SSE **已经实现并接入独立 Chat**：FastAPI `StreamingResponse`，前端使用 `POST + fetch + ReadableStream`，这适合带 JSON 消息体、Owner header 与 `AbortController` 的现有栈；浏览器 `EventSource` 不适合该 POST 契约。现有 JSON `/api/v1/agent/chat` 保持独立，不受 SSE 路由影响。`run_workflow` 是异步的，工具节点 `await REGISTRY.execute`；队列保持一次请求内的事件顺序，批量工具按调用顺序执行。

| 事件 | 当前发出时机 | 数据契约/建议 |
| --- | --- | --- |
| `message.started` | worker 开始执行 | `{sessionId}`；建议增加 `messageId`，供断线重试去重。 |
| `tool.started` | 单个已验证调用执行前 | `{callId,toolName,status:"running",summary}`。 |
| `tool.completed` | 该工具成功返回后 | 同一 `callId`，`status:"completed"`；如需展示证据，增加受控摘要。 |
| `tool.failed` | 已开始的工具发生被捕获的错误 | 同一 `callId`，`status:"failed"`、安全错误码。 |
| `message.completed` | 回答与历史写入成功后 | `{sessionId,answer,toolsUsed,toolEvents,analysisUsed,personaResult,dataQuality,limitations,status}`；当前 `limitations` 在此路由固定为空数组。 |
| `error` | 模型/超时/步骤/持久化等失败 | `{code}`；不保存不完整轮次。路由进入流之前的 401/404/422/409 等仍是普通 HTTP 错误。 |

当前流处理在客户端断开时取消 worker，Agent 总超时与代理超时也有限制；但取消发生于写库边界时存在“答案已保存、客户端未收到完成事件”的可能。重试同一消息目前没有 `messageId`/幂等键，会再次执行工具并可能写出重复回答。另有单实例 `ChatSessions.busy` 锁，跨实例不能防并发写同一 SQLite JSON 列；应在扩容前处理。Next 代理的 175 秒超时长于 Agent 默认 150 秒，但实际运行环境对流式响应的缓冲/超时仍需部署验证。前端 SSE 解析器只按 `\n\n` 切帧，建议在生产验证 CRLF、分块边界、异常关闭和最后一帧；当前测试主要覆盖规范 LF 帧。

## 6. 最小 API 设计：复用现有端点

下面五个建议端点**已经存在**，FastAPI 与同源 Next 代理路径同名。所有路由都要求 `X-Chat-Owner` 长度 32–256，并按 wallet 校验；代理还拒绝显式跨站 `Origin`/`Sec-Fetch-Site`。这只是浏览器生成的匿名 bearer token，不是账号认证或钱包签名。列表/详情/删除/发送查询以 `owner_hash + wallet` 隔离；创建时验证钱包形状。具体请求/响应：

| 端点 | 请求 | 当前响应 | 是否复用/剩余问题 |
| --- | --- | --- | --- |
| `POST /api/v1/chat/sessions` | JSON `{walletAddress}` | `{sessionId,walletAddress,title,createdAt}` | 直接复用；没有账号身份。 |
| `GET /api/v1/chat/sessions?walletAddress=...` | 查询 wallet | `{sessions:[{sessionId,walletAddress,title,lastMessage,updatedAt,createdAt}]}`，最多 100 条 | 直接复用；超过 100 条无分页。 |
| `GET /api/v1/chat/sessions/{sessionId}?walletAddress=...` | UUID + wallet | 会话摘要加 `messages:[{role,content,toolEvents}]` | 直接复用；数据库 `turns` 不对浏览器暴露。 |
| `DELETE /api/v1/chat/sessions/{sessionId}?walletAddress=...` | UUID + wallet | `{deleted:true}` | 直接复用；仅清理当前进程的内存记录。 |
| `POST /api/v1/chat/sessions/{sessionId}/messages/stream?walletAddress=...` | JSON `{content}`，1–4,000 字符 | `text/event-stream`，见上表 | 直接复用；尚无幂等 `messageId`、断线恢复、结构化完成证据。 |

旧 `POST /api/v1/agent/chat` 仍可供兼容/非流式调用，但它不创建 SQLite 会话；不要把它的 `sessionId` 传给新路由，也不要在产品 UI 中并列展示两套历史。前端的旧代理带请求限流，新的 sessions 代理目前只做 Origin、Owner 长度、wallet、路径及请求体字符串长度不超过 16,384 的限制，**没有同等调用限流**；上线前应复核资源保护与错误码透传。代理也没有验证 Owner token 属于哪个用户；在无账号体系时这属于产品身份模型限制。

## 7. 推荐实施顺序与准确改动位置

1. **收敛产品入口与左侧报告。**在 `app/result/[wallet]/page.tsx`、`components/copilot/AgentChat.tsx`、`app/copilot/[wallet]/page.tsx`、`components/copilot/PersistentWalletChat.tsx` 明确正式入口为持久化分屏页；决定旧内嵌 Chat 是否改接现有 `useChatStore`，避免两个不互通的 session ID。若要求左栏完整报告，在 `components/copilot/WalletReportPanel.tsx` 复用 `components/PersonaResultView.tsx` 的展示链，并验证故事弹层。更新 `components/copilot/copilot-pokemon.css`、必要时 `components/copilot/copilot.css`；保留宝可梦视觉和响应式切换。
2. **固定身份和部署边界。**在 `agent-service/app/core/config.py` 的 `CHAT_DB_PATH` 配置持久化卷；审查 `agent-service/app/core/chat_history.py`、`app/core/chat_sessions.py`、`app/api/routes/conversations.py` 的单实例、并发与恢复行为。产品若需要跨设备历史，先确定用户认证/钱包授权，不添加平行的 Session 管理器。
3. **完善事件和失败语义。**在 `agent-service/app/clients/openai_client.py`、`app/graph/workflow.py`、`app/api/routes/conversations.py` 定义可观察的请求、启动、完成、失败和最终答案；在 `lib/chat/sessionStore.ts`、`components/copilot/ChatUiParts.tsx` 渲染真实事件与受控证据。工具仍由 `app/tools/registry.py` 执行，保持 Responses API 与现有 LangGraph 图。
4. **补齐可靠性和契约测试。**在 `lib/agent/chatProxy.ts`、`app/api/v1/chat/sessions/route.ts`、`app/api/v1/chat/sessions/[...segments]/route.ts` 审查限流、错误透传、流取消；在 `agent-service/tests/test_conversations.py`、`lib/chat/sessionStore.test.ts`、`components/copilot/PersistentWalletChat.test.tsx` 加入断线/重复提交、验证失败、并发、钱包切换及平板手机布局验证。若后续加入消息幂等键，只扩展现有发送端点。

## 8. 技术风险与待决问题

- **身份：**匿名浏览器 Owner token 不能证明钱包控制权；清除本地存储、换设备会失去原历史访问。需决定是否接受“单浏览器匿名聊天”。
- **部署：**SQLite 相对路径必须落到持久化卷；多 Agent 实例下进程内 busy 锁与各自数据库会造成上下文分裂或写入竞争。
- **数据一致性：**独立分屏报告可读取过期本地快照，Agent 可重新分析实时钱包；需要决定展示快照时间和刷新策略。
- **双聊天路径：**结果页内嵌 Chat 的会话不在历史列表中，服务重启失效；用户可能误以为它与独立分屏对话相通。
- **证据粒度：**目前只有工具状态、名称、`callId` 和安全错误码；完整工具输出、引用、耗时和最终回答生成事件未单独持久化。
- **流可靠性：**断线后无法恢复流或判断已提交的回答；缺少消息幂等 ID。真实反向代理的缓冲和超时需验证。
- **视觉：**当前左侧是简化报告；如果目标是结果页完全一致，需要核对特殊人格、故事弹层和窄屏交互。

## 核查方式

只读核对了路由、存储、图执行、工具注册表和 React 调用链。现有自动化测试运行结果：FastAPI `test_conversations.py`、`test_chat_api.py`、`test_multi_tools.py` **20 passed**；前端 `sessionStore.test.ts` 与 `PersistentWalletChat.test.tsx` **4 passed**。这些测试证明代码路径和模拟服务契约，不等于已在生产网络、代理、多个 Agent 副本或真实 OpenAI 调用上做端到端验证。
