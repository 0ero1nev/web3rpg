# M5.3 — AI Chat 端到端验证与体验改进

日期：2026-12-04（Asia/Shanghai）。本次测试使用本地前端 `127.0.0.1:5173`、FastAPI Agent `127.0.0.1:8000`、已配置的 DeepSeek Responses 兼容接口、现有 Helius Analyzer 与 DEX Screener。测试会话使用独立的临时 SQLite 文件；原有 `agent-service/data/chat.sqlite3` 未写入测试对话。保留 OpenAI Responses API 调用方式、LangGraph、中央 Tool Registry 和原有 Chat API。

## 1. 真实钱包与数据边界

钱包：`9qJxKGHWewt93GUk5tWHgYvyChZWuHN2P7X5toDwh8Ef`。本地 Analyzer 返回的是现有缓存快照，包含 **10,000 笔获取交易、10,000 笔分析交易**；`historyComplete=false`、`pricingCoverage=0.6667`、`confidence=LOW`。这不是一次重新拉取完整链上历史的耗时基准。当前人格为 **ISAAC NEWTON**（match 64，confidence 90），不是 Icarus。

近 30 天交易画像实际返回：Swap 频率 **122.67 次/天**、平均有效买入额 **$27.94**、买入额代币集中度 **21.36%**。胜率、盈利因子、平均盈亏、毛已实现盈亏与最大回撤均不可用；成本与期初库存未获完整验证。以上数值是该次本地工具输出，不代表当前链上实时钱包状态。

## 2. 多轮对话实测

下表的 `callId` 是真实模型请求的调用标识；工具由后端执行。一次 SSE 请求中的开始、完成或跳过事件均使用同一 ID。问答使用同一钱包绑定的 SQLite 会话；Agent 重启后继续了已保存的会话。

| 场景 | 实际工具轨迹 | 实际结果 |
| --- | --- | --- |
| “分析我的交易行为” | `analyze_wallet` `call_00_3RKlFJSB1LIYEAEl0CaR8837` → `get_trading_profile` `call_01_3BUzwpQPE4LYcYZoE22G1979`，各有 started/completed | 最终中文摘要列出可用交易行为指标；成本相关表现指标显示“不可用”及原因，没有补零。 |
| “为什么被归类为 Icarus？” | `analyze_wallet` `call_00_l3gdd1nDwqG3AGodAstn9857` started/completed | 明确纠正为 Newton；引用 4/6 次再入、3/4 次更高价再入、+1.5% 中位溢价；说明 Icarus 缺少峰值价格覆盖和涨后跌证据，并披露部分历史。 |
| “我大部分亏损来自哪里？” | `get_trading_profile` `call_00_puDSerSBtnO60JZLjeGM8816` started/completed | 直接回答没有按代币核实的亏损归因，毛已实现盈亏不可用，未知成本不能按零处理。没有给出虚构的亏损排名或金额。 |
| “刚才讨论的那个代币现在价格是多少？” | 在未明确 mint 的会话中没有执行价格工具 | Agent 要求完整 mint 地址，没有随意挑选钱包中的代币。最初一轮改动前曾产生未获证实的工具调用并以 `AGENT_REQUEST_FAILED` 结束；现有校验会跳过这种调用并要求澄清。 |
| 明确 mint 后问当前价，再问“它最近的价格怎么样？” | 首轮 `get_token_price` `call_00_VkSGsEAyO8yAV6Y01EJM0664`、`get_token_info` `call_01_ynK6teTU7mnAOgfbLyA14451`；下一轮 `get_token_price` `call_00_bTO447W65JkxPEhKcv4R8634` | 对 `HW4HPMHwUE6j45YesgvsX9sAqrSG4UBGscGx7mmupump`，DEX Screener 在 2026-12-03 16:54 UTC 返回单点报价约 **$0.002806**。下一轮沿用该 mint，明确说明现有工具不提供历史价格序列，不能据此报告近期涨跌趋势。 |

价格只代表当时返回的交易对报价；不在本报告中当作最新价格使用。一次较早的 800 token 模型输出预算导致工具成功后仍以 `INVALID_RESPONSE` 结束：诊断记录显示模型响应 `status=incomplete`、`reason=max_output_tokens`，输入约 32,289 tokens、输出达到 800。现将预算设为可配置的默认 1,800，并把同类问题归为 `MODEL_OUTPUT_LIMIT`。重新执行交易行为与亏损问题后均得到完成帧。真实提供方的输出长度和可用性仍可能变化。

前端同源代理的创建、列表、详情和 POST SSE 也进行了实际 HTTP 检查：返回 200，SSE `Content-Type: text/event-stream`，收到 `message.started` 与 `message.completed`。同一真实会话用正确钱包/Owner 可读取 10 条消息；改用另一个钱包或 Owner 均返回 404。浏览器 UI 自动化未完成：本次会话的本地浏览器控制接口明确返回“Local browser access is unavailable for this chat”；不能把 HTTP 与组件测试称为真实浏览器视觉验收。

## 3. 工具活动与证据

工具节点在真实执行前发 `tool.started`，完成或受控失败后按相同 `callId` 发 `tool.completed`/`tool.failed`。整批调用若因参数或调用预算未通过校验，实际没有执行，后端发 `tool.skipped`；来源不明确的跨轮代币引用也会发 skipped，并向模型提供安全错误以生成澄清答复。前端按 `callId` 合并重复状态，多个调用分别显示，可展开查看后端白名单字段。白名单包括分析人格、历史/估值覆盖、交易画像指标状态/样本，以及市场数据源、报价时间与当前价；不展示工具内部参数、服务凭据或原始交易 JSON。

聊天消息中的解释是模型或确定性摘要生成；“工具返回的证据”只来自真实工具输出，二者在 UI 中区分。历史 assistant 消息保存对应的 `toolEvents`，再次打开会话仍能展开。交易画像的确定性摘要以工具指标 `availability` 为准：不可用指标展示原因，不从旧估值摘要推断已实现收益。Persona 问答仍由模型组织文字；改进了约束提示，但无法仅凭提示数学证明所有自然语言表述都正确，仍需对高风险金额主张保持审查。

## 4. 失败与恢复验证

| 情况 | 验证方式与结果 |
| --- | --- |
| Agent 总超时 | Python 集成测试注入慢模型：发 `AGENT_TIMEOUT`，不保存未完成轮次。 |
| 工具执行失败 | Python 集成测试注入市场数据失败：真实节点发 started → failed，`callId` 一致，失败事件随最终消息保存；未生成模拟价格。 |
| 工具参数/调用上限 | Python 测试确认先跳过整批、零工具执行；无证据的代币引用返回澄清而不是查询任意 mint。 |
| SSE 中断或网络断开 | 前端测试模拟缺少完成帧与 fetch 断线：重新读取服务器详情；已提交的答案恢复显示，未提交的乐观消息清除。不会自动重发可能已完成的请求。 |
| 重复提交 | 前端 `sending` 门禁测试确认并发点击只发送一次；服务器同会话忙碌锁防止同时处理。完成后的手动重复发送尚无幂等键。 |
| 发送中切换会话 | 前端测试确认切换会取消旧流、读取新会话历史，旧乐观消息不串入新会话。 |
| 刷新/服务重启 | 前端重新初始化与 Python 重建 store 的测试通过；真实会话在本地 Agent 重启后继续。持久性取决于 SQLite 文件仍存在。 |
| SQLite 写入失败 | Python 测试注入写入异常：发 `CHAT_PERSISTENCE_FAILED`，不发完成帧，库中无半条消息；恢复写入后重新发送成功。 |

## 5. 数据库存储配置

默认 `CHAT_DB_PATH=data/chat.sqlite3` 相对 Agent 应用目录，实际为 `agent-service/data/chat.sqlite3`；环境变量可设绝对路径。Agent 启动时检查数据库目录可创建临时文件，并通过回滚事务确认 SQLite 文件可写。`agent-service/.env.example` 记录默认路径、模型输出预算和生产持久化卷要求。真实测试使用 `/tmp/onchain-persona-m5-3-e2e.sqlite3`，不代表生产卷已配置。仓库没有 Agent 部署卷清单；生产重启/重新部署持久性仍需在部署环境验证。多副本仍需跨实例并发控制。

## 6. 改动文件

| 文件 | 内容 |
| --- | --- |
| `agent-service/app/clients/openai_client.py`、`app/core/config.py`、`agent-service/.env.example` | 可配置输出预算、明确截断错误、金融证据与代币追问约束。 |
| `agent-service/app/graph/workflow.py`、`app/graph/state.py`、`app/tools/registry.py` | 从已保存工具结果验证跨轮 mint；实际 skipped/failed 事件；安全证据字段；无证据价格请求澄清。 |
| `agent-service/app/tools/trading_summary.py` | 中文确定性指标说明与亏损来源缺证据答复。 |
| `agent-service/app/core/chat_history.py` | 启动时验证 SQLite 目录和文件可写。 |
| `lib/chat/sessionStore.ts`、`components/copilot/PersistentWalletChat.tsx`、`ChatUiParts.tsx`、`copilot-pokemon.css` | 失败后恢复权威历史、发送中切换会话、保留失败活动、可展开工具证据与友好错误提示。 |
| `agent-service/tests/test_multi_tools.py`、`test_conversations.py`、`test_trading_profile.py`、`lib/chat/sessionStore.test.ts`、`components/copilot/PersistentWalletChat.test.tsx` | 多轮、调用顺序、证据、错误、持久化和 UI 状态回归。 |

## 7. 测试与未完成验收

- Python 全量：**56 passed**。
- 前端 Node 全量：**184 passed**。
- TypeScript `npx tsc --noEmit`：通过。
- 改动前端文件 ESLint：通过。
- `npm run build`：通过。

浏览器实际布局、长对话滚动、移动端触控和真实浏览器刷新后的视觉状态未能在本次环境观察。旧 `scripts/test-copilot-browser.mjs` 仍针对 M5.1 前的 `/api/v1/agent/chat` JSON 界面，不能作为当前统一 SSE 界面的验收脚本。真实网络断开、真实磁盘故障、生产代理缓冲和多实例并发仅由模拟/代码测试覆盖；应在对应环境复测。单点价格工具不提供历史行情，近期走势仍不可用。匿名 Owner token 不证明钱包所有权，清空浏览器存储会失去旧会话访问凭据。
