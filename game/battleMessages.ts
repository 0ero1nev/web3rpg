import type { FighterClass } from "@/types/game";
export const attackMessages: Record<FighterClass, string[]> = {
  ASSASSIN: ["精准抓住了开场机会。", "在 K 线收盘前止盈。", "在第一个区块就冲了进去。"],
  MAGE: ["召唤了一根剧烈波动的 K 线。", "给自己的信念加上了杠杆。", "让整个市场陷入追涨情绪。"],
  WARRIOR: ["连续拿下盈利交易。", "毫不犹豫地逢低买入。", "继续加码盈利仓位。"],
  PALADIN: ["扛过了回撤。", "把耐心变成对手的压力。", "拒绝卖出。"],
};
