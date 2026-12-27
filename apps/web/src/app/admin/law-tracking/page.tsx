"use client";

import { Suspense } from "react";
import { useSearchParams } from "next/navigation";
import { Segmented, Skeleton } from "@/components/ess-ui";
import { LAW_TRACKING_VIEWS, parseLawTrackingView, type LawTrackingView } from "@/lib/law-tracking";
import { LawWatchPanel } from "@/components/LawWatchPanel";
import { LeaveStandardsView } from "./_views/LeaveStandardsView";
import { PayrollLogicView } from "./_views/PayrollLogicView";
import { SettingCheckView } from "./_views/SettingCheckView";

/**
 * 出勤與簽核 › 法規追蹤（2026-12-27 業主：「在一個地方看到系統記假的標準、算薪水的邏輯跟法規更新紀錄」）。
 * 三個檢視記在網址 ?view=（比照打卡紀錄頁）：記假標準（預設）／算薪邏輯／法規更新紀錄。
 * 法規更新紀錄與「設定 → 法規更新」共用 components/LawWatchPanel（同一支 /law-watch API），這裡傳 readOnly：不出現「立即檢查」與
 * 「標為已處理」。整頁唯讀；權限同法規更新（HR／平台管理員）。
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
      {view === "updates" && (
        <>
          {/* 公司設定檢查的一行摘要，對照表在「設定 → 規則參數」；「設定 → 法規更新」頁不變。 */}
          <SettingCheckView />
          <LawWatchPanel readOnly />
        </>
      )}
    </>
  );
}
