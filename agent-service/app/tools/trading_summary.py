from app.schemas.trading import TradingMetric, TradingProfile


def _display(metric: TradingMetric) -> str:
    value = metric.value
    if value is None:
        return f"不可用（样本 {metric.sample_size}；{metric.reason or '缺少可信数据'}）"
    match metric.unit:
        case "fraction":
            formatted = f"{value:.2%}"
        case "USD":
            formatted = f"{'-' if value < 0 else ''}${abs(value):,.2f}"
        case "seconds":
            formatted = f"{value / 3600:,.2f} 小时"
        case "multiple":
            formatted = f"{value:,.2f}×"
        case _:
            formatted = f"{value:,.2f} 次 Swap/天"
    return f"{formatted}（部分覆盖）" if metric.availability == "PARTIAL" else formatted


def summarize_trading_profile(profile: TradingProfile, question: str = "") -> str:
    """Render trading claims directly from the measured fields and rule findings."""
    window = {"30D": "近 30 天", "90D": "近 90 天", "ALL": "已观察到的全部历史"}[profile.period.id]
    style = profile.trading_style
    metrics = profile.metrics
    performance = [
        ("胜率", metrics.win_rate),
        ("盈利因子", metrics.profit_factor),
        ("平均盈利", metrics.average_win),
        ("平均亏损", metrics.average_loss),
        ("盈亏比", metrics.risk_reward_ratio),
        ("毛已实现盈亏", metrics.gross_realized_pnl),
        ("最大回撤", metrics.maximum_drawdown),
    ]
    behavior = [
        ("Swap 频率", metrics.trading_frequency),
        ("平均持仓时长", metrics.average_holding_time),
        ("平均开仓投入", metrics.average_position_size),
        ("买入额代币集中度", metrics.token_concentration),
    ]
    if metrics.average_buy_size is not None:
        behavior.insert(2, ("平均有效买入额", metrics.average_buy_size))
    notes = " ".join(profile.data_quality.limitations)
    style_label = {"HOLDING": "持有型", "ACTIVE": "活跃交易", "MIXED": "混合型",
                   "INSUFFICIENT_DATA": "证据不足"}[style.id]
    sections = [f"**{window} · {style_label}**\n\n以下数值来自 get_trading_profile 工具；不可用项不推算。"]
    if any(word in question.lower() for word in ("亏损", "损失", "赔钱", "loss")):
        sections.append("**亏损来源**\n\n当前工具没有按代币核实的亏损归因明细，无法确定主要亏损来源。"
                        + (" 毛已实现盈亏也不可用，未知成本不能按零处理。"
                           if metrics.gross_realized_pnl.availability == "UNAVAILABLE" else ""))
    for label, items in [("表现指标", performance), ("交易行为", behavior)]:
        lines = "\n".join(f"- {name} · {_display(metric)}" for name, metric in items)
        sections.append(f"**{label}**\n\n{lines}")
    for label, findings in [("优势依据", profile.strengths), ("风险依据", profile.weaknesses)]:
        detail = " ".join(finding.description for finding in findings)
        sections.append(f"**{label}**\n\n{detail or '当前周期没有达到证据阈值的结论。'}")
    if notes:
        sections.append(f"**数据质量（工具原文）**\n\n{notes}")
    return "\n\n".join(sections)
