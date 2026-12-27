"use client";

import { Suspense } from "react";
import { useSearchParams } from "next/navigation";
import { Segmented, Skeleton } from "@/components/ess-ui";
import { LAW_TRACKING_VIEWS, parseLawTrackingView, type LawTrackingView } from "@/lib/law-tracking";
import LawWatchPage from "../settings/law-watch/page";
import { LeaveStandardsView } from "./_views/LeaveStandardsView";
import { PayrollLogicView } from "./_views/PayrollLogicView";

/**
 * 假單與簽核 › 法規追蹤（2026-12-27 業主：「在一個地方看到系統記假的標準、算薪水的邏輯跟法規更新紀錄」）。
 * 三個檢視記在網址 ?view=（比照打卡紀錄頁）：記假標準（預設）／算薪邏輯／法規更新紀錄。
 * 法規更新紀錄直接重用「設定 → 法規更新」整頁（同一支 /law-watch API 與同一套元件）。唯讀；權限同法規更新（HR／平台管理員）。
 */
export default function LawTrackingPage() {
  // useSearchParams 需要 Suspense 邊界（next build 的 CSR bailout 規則）。
  return (
    <Suspense fallback={<Skeleton lines={4} />}>
      <LawTrackingContent />
    </Suspense>
  );
}

function LawTrackingContent() {
  const view = parseLawTrackingView(useSearchParams().get("view"));
  const setView = (next: LawTrackingView) => {
    const url = new URL(window.location.href);
    if (next === "leave") url.searchParams.delete("view");
    else url.searchParams.set("view", next);
    window.history.replaceState(null, "", url);
  };
  return (
    <>
      <Segmented options={LAW_TRACKING_VIEWS} value={view} onChange={setView} aria-label="法規追蹤內容" className="w-full sm:w-auto" />
      {view === "leave" && <LeaveStandardsView />}
      {view === "payroll" && <PayrollLogicView />}
      {view === "updates" && <LawWatchPage />}
    </>
  );
}
