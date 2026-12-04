import type { Metadata } from "next";
import "./globals.css";
import "@/components/TradingProfileView.css";
import "@/components/copilot/copilot.css";
import "@/components/copilot/copilot-pokemon.css";

export const metadata: Metadata = {
  title: "链上人格｜钱包分析与交易助手",
  description: "分析 Solana 钱包交易，获取链上人格卡片与交易画像。",
  other: {
    "codex-preview": "development",
  },
  icons: {
    icon: "/favicon.svg",
    shortcut: "/favicon.svg",
  },
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="zh-CN">
      <body className="antialiased">{children}</body>
    </html>
  );
}
