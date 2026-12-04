# M5.4 — AI Chat 发布就绪验证

验证日期：2026-12-04。范围：分屏 Chat 的真实 Chrome 渲染、桌面和手机视口交互，以及 Agent 的本地 SQLite 持久化。保留现有 Agent、Analyzer、Responses API 和工具执行逻辑。

## 测试边界

浏览器测试使用系统安装的 Google Chrome（headless）和临时安装的 Playwright Core；项目依赖清单未改变。左栏使用此前真实钱包 `9qJxKGHWewt93GUk5tWHgYvyChZWuHN2P7X5toDwh8Ef` 的 Analyzer 返回快照：10,000 笔交易，当前人格为 Isaac Newton，历史不完整。为了稳定重现长对话、工具详情和移动端状态，浏览器测试**拦截 Chat API 并提供布局测试消息及 SSE 形状的事件**。截图中的聊天文本和 `fixture-call-1` 是测试数据，不是实时 Agent 输出；真实工具调用已在 [M5.3 报告](./M5_3_CHAT_E2E_REPORT.md)验证。本次没有在真实 iOS/Android 设备上打开系统键盘。

自动浏览器断言和几何测量保存在 [browser-results.json](./screenshots/m5_4/browser-results.json)。以下为实际截图：

| 视图 | 截图 |
| --- | --- |
| 1440×900 分屏，真实钱包报告与长聊天 | [桌面分屏](./screenshots/m5_4/desktop-split.png) |
| 展开工具返回的证据 | [桌面工具详情](./screenshots/m5_4/desktop-tool-details.png) |
| 375×667 手机聊天 | [手机聊天](./screenshots/m5_4/mobile-375-chat.png) |
| 375×667 手机报告与底部数据质量 | [手机报告](./screenshots/m5_4/mobile-375-report.png)、[报告底部](./screenshots/m5_4/mobile-375-report-bottom.png) |
| 手机历史抽屉与建议问题 | [历史与建议](./screenshots/m5_4/mobile-375-suggestions.png) |
| 缩短视口模拟键盘占位 | [输入框位置](./screenshots/m5_4/mobile-375-keyboard-sim.png) |

另有 390×844 与 430×932 的聊天、报告、建议问题、报告底部及短视口截图在同一目录。

## 桌面验证

- 在 Chrome 1440×900 中，左右栏分别占约 789px 与 648px；完整 `PersonaResultView`、`TradingProfileView` 和数据质量说明实际渲染。聊天输入区下沿位于视口 900px，长对话不会把输入区推走。
- 左侧报告内容 `scrollHeight=2811`、可视高度约 `675`；右侧对话内容 `scrollHeight=5890`、可视高度约 `626`。分别改变各自 `scrollTop`，确认互不联动。报告和聊天各自保留滚动位置。
- 18 轮长消息的自动换行、消息卡片和底部工具活动均正常显示。工具详情可展开，展开后自动滚到对话可视区内，显示 `callId`、状态与白名单证据；同一调用的 started/completed 在 UI 中只占一条活动记录。
- `document.documentElement.scrollWidth=1440`，没有水平溢出。CSS 修复后人格卡实际宽度为 `352px`。

## 手机验证

在 Chrome 的触摸移动视口测试了 **375×667、390×844、430×932**：

- 默认显示聊天；“分析报告 / AI 对话”按钮切换后，隐藏的面板不占空间。报告可滚至底部的数据质量与未知成本说明；375px 视口报告可滚动约 3837px。
- 历史抽屉可展开并切换到空会话；建议问题按钮可见。输入框中按 Enter 触发一次发送，测试 Chat SSE 流返回的消息和工具活动出现。长消息没有造成水平溢出。
- 三个视口的文档宽度分别等于 375、390、430px；输入区下沿分别位于 667、844、932px。将视口高度缩短到 420、564、652px 模拟键盘占位后，输入区下沿仍与新的视口底部对齐。
- CSS 使用 `env(safe-area-inset-bottom)` 作为底部内边距；浏览器模拟环境未提供真实刘海/手势条安全区数值。**真实系统键盘弹起、输入法组合输入及 iOS/Android 安全区尚未设备验证**，不能将短视口测试等同于设备验收。

## 发现与修复

1. 首次桌面截图发现左栏人格卡宽度塌缩，卡片图像不可见，原因是完整 `PersonaResultView` 复用后其卡片容器在分屏的网格可用宽度下没有明确宽度。仅在分屏报告作用域为 `.persona-result__card` 设置 `width: min(100%, 22rem)`；保留原结果页样式。复测卡片宽度 352px，图像与文字均可见。修复前证据见 [初始桌面截图](./screenshots/m5_4/desktop-initial.png)。
2. 展开位于长对话底部的工具详情时，详情会被固定输入区遮住。为工具活动的 `<details>` 增加展开后的 `scrollIntoView({ block: "nearest" })`。复测展开内容进入聊天可视区，详情下沿与聊天滚动区下沿对齐；见桌面工具详情截图。

本次未改动报告计算、Agent 工具选择或 SSE 数据来源。

## SQLite 本地持久化

默认 `CHAT_DB_PATH=data/chat.sqlite3` 相对 `agent-service/` 解析，实际路径为 `agent-service/data/chat.sqlite3`。现有文件仍在原位置，权限为 `0600`。`ChatHistoryStore` 初始化时创建父目录、建表和索引、测试目录可写，并以回滚事务检查 SQLite 文件可写。显式绝对路径由环境变量覆盖，示例在 `agent-service/.env.example`。

独立进程验证使用临时绝对路径：第一个进程创建目录、会话及一组 user/assistant 消息和工具事件；第二个新进程重新打开同一文件，恢复 **2 条消息、1 轮模型上下文**。新建目录权限 `0700`，数据库文件 `0600`。Python 自动化测试也覆盖会话创建、消息持久化、重启恢复、Owner/钱包隔离及写入失败。以上证明**本地文件保留时可跨进程恢复**，不证明容器重新部署后仍能访问该文件。

仓库没有 Agent 服务的 Docker、Kubernetes、Fly、Render、Railway 等部署清单或已配置卷的证据。前端可由 Cloudflare/Vinext 构建，但 Chat SQLite 属于独立 FastAPI 服务，不在前端 Worker 的 D1 中。部署时须给 Agent 挂载持久化目录，并设置绝对 `CHAT_DB_PATH`，例如卷挂载 `/var/lib/onchain-persona` 后设 `CHAT_DB_PATH=/var/lib/onchain-persona/chat.sqlite3`；应在实际平台确认写权限、备份、重启和重新部署恢复。多 Agent 副本仍需共享存储与跨实例并发控制。**生产持久化状态：未验证。**

## 回归与发布限制

本次变更文件：`components/copilot/copilot-pokemon.css`、`components/copilot/ChatUiParts.tsx`、本报告及 `docs/screenshots/m5_4/` 的浏览器证据。Playwright Core 安装在临时目录，没有写入 `package.json` 或锁文件。

最终回归：Agent Python 全量 `pytest -q` **56 passed**；前端 Node 全量 **184 passed**；`npx tsc --noEmit`、改动前端文件 ESLint、`git diff --check` 及 `npm run build` 均通过。Chrome 浏览器断言通过桌面与三种手机视口。当前仍需在目标设备验证真实软键盘与安全区，在实际 Agent 部署平台验证持久化卷；浏览器截图的聊天内容使用受控测试数据，不构成真实模型回答或市场数据的端到端证明。
