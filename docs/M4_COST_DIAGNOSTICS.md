# M4.1 FIFO 成本缺失原因诊断

## 结论与快照口径

这 538 笔卖出来自固定到 **2026-12-02 14:48:20 UTC**、向前取最近 3,000 笔的历史快照。重放后的 2,704 笔 Swap、2,166 笔买入腿和 538 笔卖出腿与 M3 记录一致。全部 538 笔仍无法核实 FIFO 成本，但原因不只一种：290 笔受未明代币转入影响，9 笔当笔卖出量超过可追踪批次，55 笔继承此前的库存缺口，另有 184 笔暂时只查到历史截断这一阻断因素。历史截断同时影响全部 538 笔，因此即使某笔没有观察到其他问题，也不能将它标为可核实。

钱包会继续交易。2026-12-03 的新鲜“最近 3,000 笔”窗口只有 518 笔卖出，不能用它的原因分布冒充旧快照的 538 笔。本报告分别列出两个口径。

## 数据流架构与数量

路径：Helius `/v1/wallet/{address}/history` 分页 → 签名去重与 UTC 时间/slot 排序 → parsed transaction 补充与余额读取 → `normalizeTransactions`（一笔交易一条记录，净额合并）→ `valueSwaps` → Persona 行为重建与交易画像 → `normalizeTradingEvents`（一笔交易可生成多个非报价代币腿）→ FIFO Ledger → 独立成本诊断。`analysis_diagnostics.dataFlow` 和 `ledger_diagnostics` 与原 `WalletProfile` 一同输出。`fetchedTransactions` 是供应商返回的行数，可包含重复页或断点检查的重读；`deduplicatedTransactions` 是保留的唯一签名数；`normalizedEvents`、`ledgerEvents` 是代币腿数，不能与交易笔数直接相等。

| 阶段 | 2026-12-03 新鲜 3,000 笔分析 | 旧快照复原 |
| --- | ---: | ---: |
| fetchedTransactions（供应商返回行） | 3,001 | 3,601（为重放读取 3,500 笔及重叠页） |
| deduplicatedTransactions（唯一签名） | 3,000 | 3,500 |
| 快照筛选后进入 Analyzer | 3,000 | 3,000（截止时间前 3,423 笔中取最近 3,000） |
| normalizedTransactions | 3,000 | 3,000 |
| normalizedEvents（非报价资产净变动腿） | 2,725 | 2,732 |
| swapEvents（交易级） | 2,697 | 2,704 |
| analyzedEvents（估值后交易级） | 3,000 | 3,000 |
| ledgerEvents（通过有效数量和去重检查的代币腿） | 2,725 | 2,732 |
| buyEvents | 2,179 | 2,166 |
| sellEvents | 518 | 538 |
| transferEvents | 28 | 28 |
| unclassifiedEvents | 0 | 0 |

新鲜样本的 3,001 行中有 1 个重复签名；3,000 笔都有有效时间戳并进入交易级归一化。303 笔归一化交易不是 Swap，但其中的单向转入/转出仍可能生成 Ledger 事件。Swap 不会因为“交易笔数 = 代币腿数”而被强行计数：纯 SOL/WSOL、稳定币互换、没有非报价净变动的交易不会生成非报价代币腿；多代币 Swap 可生成多腿。新鲜样本中，`swapsWithoutNonQuoteEvents=0`。FIFO 事件按 `signature:mint:action` 再去重，实际接受 2,725/2,725 条；未观察到去重丢失有效代币腿。

### 顺序审计

抓取层按时间戳、slot、签名排序；`normalizeTradingEvents` 和 FIFO 层会按时间戳、签名再排序，未保留 slot。新鲜 3,000 笔中，6 组相邻交易同秒但处于不同 slot，其中 4 组的签名顺序与 slot 顺序相反。固定的旧快照内共有 11 组同秒交易、4 组这样的逆序；这 4 组均不共享同一个非报价代币，因此未发现它们改变本次 538 笔卖出的同币 FIFO 顺序。这仍是一个真实的顺序风险，下一阶段应把 slot 传入事件层并做针对性回归测试。

## 538 笔卖出的失败原因

`failureReason` 是每笔不可核实卖出的一项**互斥主因**，计数相加为 538；`failureReasons` / `contributingReasons` 保留该卖出上所有可观察到的阻断证据，计数可重叠。主因优先选择已观察到的数量、转入、分类或价格问题，最后才用全局历史截断。这个优先级是诊断展示规则，**不改变 FIFO 批次消耗、成本或盈亏公式**。

| 主因 | 笔数 | 占 538 笔 | 具体证据 |
| --- | ---: | ---: | --- |
| `UNKNOWN_TRANSFER_IN` | 290 | 53.90% | 该币种存在单向转入，原始来源及历史成本没有被证明；此状态影响后续卖出。不能仅凭该标记断言转出方一定是另一个钱包。 |
| `AMOUNT_MISMATCH` | 9 | 1.67% | **当笔**卖出量超过当前可追踪 FIFO 批次的剩余量；窗口前买入、未明流入或解析缺口都可能造成此现象，不能按零成本补足。 |
| `INHERITED_INVENTORY_GAP` | 55 | 10.22% | 当笔卖出量可由已观察批次覆盖，但该币种先前出现过无法解释的库存缺口，后续 FIFO 顺序仍不可信。 |
| `HISTORY_TRUNCATED` | 184 | 34.20% | 该卖出暂未观察到上述局部缺口，但历史在窗口起点之前仍有交易，期初库存及最老批次顺序无法证明。 |
| **合计** | **538** | **100%** | 核实 0，未核实 538。 |

重叠的证据标记：`HISTORY_TRUNCATED` 538（100%）、`UNKNOWN_TRANSFER_IN` 290（53.90%）、`AMOUNT_MISMATCH` 9（1.67%）、`INHERITED_INVENTORY_GAP` 55（10.22%）、`UNKNOWN_OPENING_INVENTORY` 9（1.67%）、`MISSING_BUY_EVENT` 4（0.74%）。`PRICE_UNAVAILABLE`、`UNCLASSIFIED_EVENT`、`TRANSFER_OUT_UNVERIFIED` 本快照均为 0；它们仍有明确枚举和测试，不能因为本钱包未触发而删除。期初库存状态为 **已证实 0 个币种、未证实 14 个币种**：3,000 笔窗口开始前仍有更早交易，无法证明任何一个已交易币种在窗口起点的数量和成本批次顺序。9 笔还具有“首个可见动作是卖出或卖出量超出可见库存”的更强证据。9 笔当笔数量缺口占其卖出量的比例最小为 13.05%、中位数 77.23%、最大 100%；不是微小精度尾差。逐笔 `sellFailures[].unmatchedAmount` 保留原始代币数量差额。

受影响卖出最多的代币：

| Token | 未核实卖出腿 | 最常见主因 | 最早卖出（UTC） |
| --- | ---: | --- | --- |
| `8nytata1aMp19E6FtCf4Sy2iCV9hY6M5Y49JHPJQpump` | 182 | `HISTORY_TRUNCATED` | 2026-11-07 06:36:35 |
| `CLDUcbSJ9vdM5SB9aUfm7wa8SQWiHVcusfsxdvk2pump` | 71 | `UNKNOWN_TRANSFER_IN` | 2026-11-29 07:20:47 |
| `GePXefzRNUT92fcn5u8VfXpPPc9BhCmyPefKW2MRpump` | 59 | `INHERITED_INVENTORY_GAP` | 2026-11-07 06:59:22 |
| `GLr6iUY888Y1uYWuCssz38jrob9L8PR2ENvonhDnpump` | 46 | `UNKNOWN_TRANSFER_IN` | 2026-11-16 08:34:27 |
| `BJHUAfsPqwGF5py77bthECRHwkrYS3oMhx42BwFQpump` | 39 | `UNKNOWN_TRANSFER_IN` | 2026-11-20 06:30:24 |

上述时间应以 `ledger_diagnostics.affectedTokens[].earliestSellTimestamp` 的 Unix UTC 值为准；若页面展示本地时间需转换时区。

## 3,000 与 10,000 笔限制

代码中**没有固定 3,000 笔 Analyzer 限制**。上次 M3 真实测试以及本次新鲜样本均由命令行显式设置 `ANALYSIS_HISTORY_MAX_TRANSACTIONS=3000`；仓库默认是 10,000，硬上限 50,000。旧 M3 的 10,000 笔抓取和 3,000 笔 Analyzer 运行发生在不同进程。当时 `ANALYSIS_HISTORY_CHECKPOINT_DIR` 未配置，检查点只有进程内存，因此那 10,000 笔没有自动进入后来的 3,000 笔分析。本次重放配置了私有磁盘检查点并复用旧游标。`ANALYSIS_HISTORY_MAX_PAGES` 统计断点中累计的页数，从 3,500 笔继续到 10,000 笔时必须相应提高页数上限，否则会先碰到页数保护。

3,000 笔新鲜全链路 Analyzer 实测约 66.8 秒，结束时 Node heap 约 34.2 MiB，返回的 `WalletProfile` JSON 约 2.37 MiB。这是单次本机测量，结束 heap 不是峰值，不能据此证明云端请求在 10,000 笔下安全。分页读取与 parsed enrichment 已按页/批次运行，但归一化、估值、行为重建、FIFO、交易画像和结果序列化仍在单个请求内持有全量数组。

本次从私有检查点继续后，**10,000 笔完整 Analyzer 在本机成功执行**：累计读取 103 页、10,201 行（含续抓重读与 1 个重复签名），保留 10,000 个唯一交易；识别 8,723 笔 Swap、6,870 个买入腿、1,853 个卖出腿、540 个转入/转出腿。运行约 **123.6 秒**，监测到的峰值 Node heap **38.1 MiB**、峰值进程 RSS **462.1 MiB**，序列化 `WalletProfile` 为 **7.69 MiB**。RSS 包括 V8 保留空间和本机原生内存，不能等同于 Worker 实际计费内存，但已足以提示单请求容量风险。这里未在目标托管环境执行负载测试，因此只能断言“本机可执行”，不能断言“部署后稳定”。

该次 `analysis_diagnostics.dataFlow` 实际记录 `deduplicatedTransactions=10000`、`normalizedTransactions=10000`、`analyzedEvents=10000`，证明保留的 10,000 笔都进入后续 Analyzer；`normalizedEvents=9263`、`ledgerEvents=9263` 是按非报价代币净变动形成的腿数，交易级非 Swap 为 1,277 笔。它们的数量不同是数据模型不同，不是第二个 3,000 笔截断。

10,000 笔的最早记录为 **2026-08-09 10:04:47 UTC**，到上限时数据源仍有更多页，仍不能证明完整历史。1,853 笔卖出全部未核实：主因 `UNKNOWN_TRANSFER_IN` 1,689（91.15%）、当笔 `AMOUNT_MISMATCH` 17（0.92%）、`INHERITED_INVENTORY_GAP` 110（5.94%）、`HISTORY_TRUNCATED` 37（2.00%）；历史截断仍是全部 1,853 笔的共同阻断因素。窗口扩大后，转入来源不明成为更突出的局部问题。当前 10,000 笔样本有 113 个非报价币种，期初库存均无法证明。单纯扩大窗口既没有解决历史边界，也没有解决转入成本来源。

**容量判断：** 可以在本机把主动测试上限从 3,000 扩到 10,000，并且现有按页抓取/按批解析能完成；不应直接把 10,000 笔单请求视为生产安全。若目标运行环境对时长、内存或响应体有更紧的限制，应先按下一节分批并持久化中间结果。当前仅持久化原始历史检查点（且需配置 `ANALYSIS_HISTORY_CHECKPOINT_DIR`）；估值后事件、按币种账本进度和最终聚合尚无持久化。

## 下一阶段建议

1. 继续向更早历史读取，直到数据源明确耗尽或达到显式安全上限。当前 10,000 笔历史抓取已到安全上限且供应商仍有更多页，无法证明完整期初库存；扩大上限不能直接将这些卖出改为“已核实”。
2. 对 `UNKNOWN_TRANSFER_IN` 集中的代币，先核查 Helius 原始事件的来源地址、关联 token account 与是否为钱包内部转账。parsed transaction 已提供 `tokenTransfers.fromUserAccount`、`toUserAccount` 等字段，但现有归一化结果没有保留这些对手方字段。只有可证明来源钱包的成本批次，才考虑跨钱包追踪；不能把所有单向入账直接当作买入。
3. 对 9 笔当笔 `AMOUNT_MISMATCH` 及其影响的 55 笔后续卖出逐币做数量守恒审计：对照更早买入、转入/转出、token decimals、同秒 slot 顺序和解析缺行。保留卖出量、已消耗批次量与差额作为下一阶段证据。
4. 将 slot 贯穿归一化和 FIFO 排序，并保持当前成本公式与严格可用性门槛。对本快照 4 组实际逆序添加回归夹具。
5. 若 10,000 笔单请求在目标运行环境超时或占用过高，将分析拆成按 cursor 的历史页 → 规范事件块 → 按币种版本化 FIFO 状态 → 指标聚合块。每块保存输入范围、游标、签名去重集、价格来源版本和账本状态，最终仅在覆盖连续且成本证据成立时提高指标状态。避免把未验证的中间结果当成完整历史。

## 验证与复现

使用本仓库 `scripts/m4-cost-audit.ts`，由本地 server 环境提供 `HELIUS_API_KEY`，设置钱包、抓取上限和可选 UTC 截止秒。固定旧快照时使用 `M4_AUDIT_MAX=3500`、`M4_AUDIT_SAMPLE=3000`、`M4_AUDIT_AS_OF=1796222900`。脚本只输出汇总，私有 `ANALYSIS_HISTORY_CHECKPOINT_DIR` 可复用原始分页；不需要修改生产数据。失败原因、数量守恒与排序计数均有 TypeScript 回归测试。
