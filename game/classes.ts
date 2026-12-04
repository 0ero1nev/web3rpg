import type { FighterClass } from "@/types/game";
export const CLASS_INFO: Record<FighterClass, { title: string; signature: string; personality: string; emoji: string; color: string; strength: string; weakness: string }> = {
  ASSASSIN: { title: "迷因刺客", signature: "抢先入场", personality: "买得早，卖得更早。", emoji: "🥷", color: "#ff426f", strength: "入场快如闪电", weakness: "风险控制较弱" },
  MAGE: { title: "狂热法师", signature: "百倍或者归零", personality: "信念坚定，仓位大小却很随意。", emoji: "🧙", color: "#a875ff", strength: "爆发力强", weakness: "波动剧烈" },
  WARRIOR: { title: "先锋战士", signature: "连胜", personality: "积累胜利，无视噪音。", emoji: "⚔️", color: "#ff9c32", strength: "持续保持攻势", weakness: "入场方式容易被预判" },
  PALADIN: { title: "钻石骑士", signature: "钻石手", personality: "更糟的行情都扛过了，现在还持有。", emoji: "🛡️", color: "#34d9b1", strength: "下行防护出色", weakness: "入场较慢" },
};
