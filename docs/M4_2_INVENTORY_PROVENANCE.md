# M4.2 钱包历史库存来源追踪与成本重建

## 结论与审计口径

本次使用此前的真实钱包 `9qJxKGHWewt93GUk5tWHgYvyChZWuHN2P7X5toDwh8Ef`、私有 Helius 原始历史缓存，以及 **2026-12-02 14:48:20 UTC** 截止的同一批最近 3,000 笔交易。这个固定快照与 [M4.1](./M4_COST_DIAGNOSTICS.md) 的 538 笔卖出相同。缓存不入库；审计脚本只读取环境变量指定的文件。

M4.1 的 538 笔卖出均无法核实成本：主因分别为 `UNKNOWN_TRANSFER_IN` 290、`AMOUNT_MISMATCH` 9、`INHERITED_INVENTORY_GAP` 55、`HISTORY_TRUNCATED` 184。`HISTORY_TRUNCATED` 也是全部 538 笔的重叠阻断条件。本阶段找到 21 笔可与钱包余额变化核对的**代币转入**，来自 7 个不同的 `fromUserAccount`；与之相关的 290 笔卖出均可找到同币种较早的转入，但**没有证据将任一转入的成本核实为源地址的原始买入成本**。FIFO 可验证卖出仍为 **0/538**。源地址可见不等于源钱包归属已验证，更不等于有成本批次。

### 数据流和真实计数

| 阶段 | 数量 | 说明 |
| --- | ---: | --- |
| Helius 累计抓取行 | 10,201 | 检查点记录的跨次拉取总数，包括刷新头部与页重读；不是 10,201 笔不同交易。 |
| 私有缓存去重后 | 10,000 | 同一签名重复 1 次；另外的重读/头部重叠未按“重复交易”字段逐行计数。 |
| 固定快照输入 | 3,000 | 选取截止时间前最近 3,000 笔。 |
| 归一化交易 | 3,000 | 交易都有真实签名与时间戳。 |
| Swap 交易 / 买腿 / 卖腿 | 2,704 / 2,166 / 538 | 与 M4.1 一致。 |
| 交易事件 / Ledger 事件 | 2,732 / 2,732 | 包含 28 条单向转账腿。 |
| 钱包相关物理 Token Transfer | 28 | 这 28 笔解析交易内共有 141 条物理 Token Transfer；只保留 Owner 等于目标钱包的一侧。 |
| 外部转入 / 外部转出 / 已证明内部 / 未分类 | 21 / 7 / 0 / 0 | “外部”只表示解析出的 Owner 不等于目标地址且没有显式控制权证据；不判断人或机构归属。 |
| 转入源 Owner / 有可核实源买入 | 7 / 0 | 后者仍需源钱包完整历史、对应批次、历史成交价格与明确的控制权证据。 |
| 未知期初库存 Token / FIFO 可核实卖出 | 14 / 0 | 3,000 笔窗口未覆盖这些 Token 的可证明起点。 |

这 28 笔解析交易中的 28 条钱包相关转账，均包含双方 Token Account、双方 Owner、mint、amount、signature、timestamp，且物理转账的净额与目标钱包该 mint 的历史余额变化一致。21 条转入的 7 个源 Owner 贡献的转入笔数分别是 10、3、2、2、2、1、1。`UNKNOWN_TRANSFER_IN` 的 290 条卖出是受影响的**后续卖出腿**，不能与 21 条转入一一对应，也不能据此宣称这些卖出均消耗了同一转入批次。

审计脚本 `scripts/m4-2-provenance-audit.ts` 不调用价格服务；其 FIFO 主因中的 `PRICE_UNAVAILABLE` 不能用来替代 M4.1 已估值快照的 184 条 `HISTORY_TRUNCATED`。本报告的失败原因分布沿用 M4.1 已估值结果；本次脚本只核对事件、转账来源与 FIFO 核实数量。续拉后的固定 3,000 笔私有缓存重放约 **0.07 秒**、结束时 RSS **106 MiB**；这是纯本地、无估值的不同进程测量，不能推断完整 Analyzer 的耗时或峰值内存改善。

## Helius 字段审计

| 字段 | 钱包 `/v1/wallet/{address}/history` | v0 解析交易 `/v0/transactions` | 本次归一化 |
| --- | --- | --- | --- |
| source / destination Token Account | 无 | `tokenTransfers.fromTokenAccount` / `toTokenAccount` | 保留，缺失为 `null`。 |
| source / destination Owner | 无 | `fromUserAccount` / `toUserAccount` | 分开保留；绝不把 Token Account 当 Owner。 |
| mint、amount | 净余额变动 `balanceChanges` | `tokenTransfers.mint`、`tokenAmount` | 保留物理转账并与净余额核对。 |
| signature、timestamp、slot | 有 | 有 | 保留。 |
| inner instructions | 无 | `instructions[].innerInstructions` | 保留原结构及数量；数组位置本身不宣称为链上执行顺序。 |
| `preTokenBalances` / `postTokenBalances` | 无 | 本次 28 笔 v0 返回中均无 | 类型与传递路径可保留可选字段；本次没有填造。Solana RPC `getTransaction` 对抽查签名返回了各 4 条余额记录及 3 组 inner instructions，说明可按需单笔取证。 |

注意：当前 v0 解析响应的 `tokenTransfers` 只给转账明细与位置，不提供可直接用于 FIFO 的可靠全局指令序号。同交易同 mint 同时发生相反方向的净额变化时，`normalizeTransactions` 标记 `ambiguousTokenMints`，事件层保留 `UNKNOWN_FLOW`；绝不靠相同秒的签名或数组顺序硬判买卖。跨交易先按时间、slot、签名排序；同交易内部仍须进一步用 RPC 指令索引、inner instruction、前后 Token Balance 核验。

## 已实现的来源与期初库存模型

`normalizeTransferEvents` 生成 `TransferEvent`：签名、时间、slot、mint、双方 Token Account、双方 Owner、数量、类型、置信度、解析数组索引、是否核对钱包净额。分类必须同时满足双方 Owner、双方 Token Account 和目标钱包余额净额匹配。目标钱包与另一地址之间默认为 `external_in` / `external_out`；只有调用方提供**事先验证**的受控 Owner 集合时，跨地址移动才可标为 `internal`。同一 Owner 的 Token Account 间移动也可标为内部。证据不齐或净额不符则为 `unknown`。普通生产分析没有自动推断的受控 Owner 集合。

`buildInventoryProvenance` 将估值买入记作 `swap_buy`，可匹配的转入记作 `external_transfer` 或显式已验证的 `internal_transfer`，保留源 Owner 与转入签名。转入成本始终为 `null` / `unknown`，直至有独立、完整、可按数量与时间匹配的源账本；该阶段不跨钱包合并 FIFO。空投不能仅凭转入判定，所以 `airdrop` 类型虽保留，当前不自动产生。无法唯一匹配物理转账时为 `unknown` / `partial`。

`buildOpeningInventory` 为每个交易过的非报价 Token 记录最早可见买入、转入、卖出与无法解释的卖出数量。只要历史截断，期初数量返回 `null`、状态 `unknown`，不能写成零。仅当数据源完整耗尽且事件流无数量缺口，才能返回 `verified_zero`。来源状态单独存放，不改变现有 FIFO 批次成本公式或 13 项指标公式；物理 Token Transfer 不会触发 FIFO 重置，转入仍以未知成本批次进入原账本，转出仍按原账本消耗。

本快照无已验证受控的其他钱包，也没有七个源 Owner 的完整成本账本，因此 21 条转入均不能继承美元成本。下一步若要证明原始买入，至少需要：源地址历史中相应 mint 的连续库存与买入事件、精确数量和先后次序、当时真实成交 USD、跨地址归属的明确证据；如果来源是第三方转账，即使找到其买入，也不能把对方买入价直接作为当前钱包的税务或交易成本。

## 历史追溯与终止状态

现有 `fetchTransactionHistory` 已持久化签名去重、分页游标、累计页数，并在恢复时先刷新头部，避免漏掉新交易。`traceTokenHistory` 复用该连续钱包历史，只在已拉取记录中筛选目标 mint。**当前钱包 history API 没有 mint 过滤参数**，所以这个方法不能跳过无关历史页；也不应只追当前持仓 Token，已退出 Token 的卖出同样依赖旧成本。Helius 的 Parsed Events Scan 可按 mint 搜索，属于后续可评估的另一数据源，目前未混入这条已验证的钱包游标链。

停止状态严格区分：收到明确无更多页且没有缺失数据是 `source_exhausted`；达到交易数或页数上限且仍有游标是 `truncated`；时间窗口起点是 `window_start`；取消或错误分别保留 `cancelled` / `error`。此钱包 10,000 笔缓存仍有下一游标，结论只能是 **`truncated`**，不能写 `source_exhausted`。即使继续多拉若干页，只要还有游标，期初库存仍未知。每个 Token 的“最早可见事件”只表明本地样本边界，不表明链上首次出现。

真实续拉测试：从同一私有检查点把钱包历史上限提高到 **12,000**，累计抓取行变为 **12,292**、累计 **124** 页；按 `CLDUcbSJ9vdM5SB9aUfm7wa8SQWiHVcusfsxdvk2pump` 后筛选，得到该 mint 的 **482** 笔关联交易；仍有下一游标，终止原因为 `truncated`。固定 3,000 笔快照重放仍得到 538 笔卖出、21 条转入及相同的 290 条受影响卖出。此次只取历史并筛选，没有运行完整 Analyzer；耗时 **94.7 秒**，结束时 RSS **93.2 MiB**，因此不能把该内存数值与完整 Analyzer 的峰值 462 MiB 直接比较。12,000 笔仍不足以证明该币种的首次库存，更不能解除 538 笔卖出的历史截断阻断。

## 分批分析架构评估（设计，未全面重构）

M4.1 量测 10,000 笔完整 Analyzer 约 **124 秒**、峰值 RSS **462 MiB**、结果 JSON **7.69 MiB**。这已不适合让单个 HTTP 请求一直等待。建议先做持久化 Analysis Job，保留现有 Agent 与同步 Analyzer API 兼容：同步入口可返回已有完成缓存；长任务返回 `job_id` 和进度，后台继续调用现有归一化、估值与 FIFO 函数。

```text
Analysis Job（wallet、窗口、版本、状态、终止原因、游标、进度）
  → Fetch Batch（例如 500–1,000 笔；持久化游标）
  → Raw Transactions（wallet + signature 唯一键，原文哈希）
  → Normalize Batch（确定性的解析版本）
  → Normalized Events（wallet + signature + mint + event kind + 版本 唯一键）
  → Position Ledger checkpoint（按 mint；事件水位与输入版本）
  → Metric snapshot（13 项原公式 + 覆盖率 + 诊断）
```

每批先原子保存原文和游标，再写归一化事件；游标只能在该批写成功后前进。重试按唯一键 upsert，不能重复累计事件或指标。事件以 `(timestamp, slot, 可证实的指令顺序, signature)` 排序；未知同交易顺序仍留 `UNKNOWN_FLOW`。向更早历史回填时，**不能把旧事件追加到已计算 FIFO 末尾**：需从受影响 Token 最早事件开始重放其账本，随后重新计算依赖它的指标。增量追加新交易才可从经过校验的 Token 账本 checkpoint 向前推进。每个 checkpoint 记录覆盖边界、事件版本、成本未知批次和输入哈希，支持恢复与审计。

容量估算：10,000 笔原始缓存约 7.8 MiB，结果约 7.69 MiB；额外归一化事件、索引、版本快照和数据库开销将增加存储。500–1,000 笔/批约 10–20 批/10,000 笔；总 API 调用与估值工作不会凭分批消失，后台总耗时可能相近甚至略增，但可控制单次内存和 HTTP 等待时间。峰值内存下降幅度要以原型实测，不能把 462 MiB 简单按批次比例线性缩小。优先做 1,000 笔原型，验证重放幂等、断点恢复、回填旧事件、任务取消与进度，再决定数据库及 Worker 选型。

## 验证与剩余工作

- 自动化测试覆盖：转入/转出/内部转账、显式受控 Owner、缺失 Owner/Token Account、余额净额不符、未知期初库存、相同时间不同 slot 的 FIFO 顺序、同交易相反方向保留未知、Helius 字段传递、分页去重与断点、`source_exhausted` 对 `truncated`。
- 固定快照只证明 **7 个源 Owner 地址可定位**；未对这些地址建立完整、经授权且可验证的钱包归属和 FIFO 链，原始买入可核实数仍为 0。
- 下一阶段先为 21 条转入建立签名级证据包，按受影响卖出数优先调查源历史；取 RPC 指令索引与 pre/post Token Balance 处理同交易复杂流；再用有限批次实现持久化任务原型。历史截止前不能解除全局 `HISTORY_TRUNCATED`。

重放命令示例（私有缓存路径由操作者指定）：

```bash
M4_2_HISTORY_CACHE=/private/path/history.json \
M4_2_PARSED_CACHE=/private/path/parsed.json \
M4_2_AS_OF=1796222900 \
npx tsx scripts/m4-2-provenance-audit.ts
```

资料：[Helius Wallet API](https://www.helius.dev/wallet-api)、[Token Account Filters](https://www.helius.dev/blog/solana-token-accounts-history)、[Parsed Events Scan](https://www.helius.dev/blog/parsed-events-scan)、[Parsed Events API](https://www.helius.dev/blog/parsed-events-and-streams)。
