"use client";

import { LawWatchPanel } from "@/components/LawWatchPanel";

/** 設定 → 法規更新。畫面本體在 components/LawWatchPanel（「法規追蹤 → 法規更新紀錄」以唯讀方式共用同一份）。 */
export default function LawWatchPage() {
  return <LawWatchPanel />;
}
