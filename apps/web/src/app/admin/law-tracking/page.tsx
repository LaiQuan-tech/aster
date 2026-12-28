"use client";

import { apiErrorMessage } from "@/lib/api-client";
import { Suspense, useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import { Segmented, Skeleton } from "@/components/ess-ui";
import { Card } from "@/components/admin-ui";
import { LAW_TRACKING_VIEWS, parseLawTrackingView, type LawTrackingView } from "@/lib/law-tracking";
import { getLawWatch, taipeiTime, type LawWatchView } from "@/lib/law-watch-api";
import { LawWatchPanel } from "@/components/LawWatchPanel";
import { LeaveStandardsView } from "./_views/LeaveStandardsView";
import { PayrollLogicView } from "./_views/PayrollLogicView";
import { SettingCheckView } from "./_views/SettingCheckView";

/**
 * 法規狀態（2026-12-27 業主簡化：目的只有兩個——系統符合法規、管理員看得出系統有在跟蹤最新法規）。
 * 進來先給結論：綠燈／待確認幾項、上次檢查、追蹤幾部法規；沒事明說「不用處理」。
 * 詳細（記假標準／算薪邏輯／更新紀錄）收合在下方，要看再展開。
 * 舊「設定 → 法規更新」併入這頁（舊網址轉址到 ?view=updates）；待確認事項也在每日待辦摘要與通知出現，不遺漏。
 */
export default function LawTrackingPage() {
  return (
    <Suspense fallback={<Skeleton lines={4} />}>
      <LawTrackingContent />
    </Suspense>
  );
}

function LawTrackingContent() {
  const view = parseLawTrackingView(useSearchParams().get("view"));
  const [detailOpen, setDetailOpen] = useState(view === "updates");
  const [data, setData] = useState<LawWatchView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const setView = (next: LawTrackingView) => {
    const url = new URL(window.location.href);
    if (next === "leave") url.searchParams.delete("view");
    else url.searchParams.set("view", next);
    window.history.replaceState(null, "", url);
  };
  useEffect(() => {
    getLawWatch().then(setData).catch((err) => setError(apiErrorMessage(err, "載入失敗")));
  }, []);

  const pending = data ? data.changes.filter((c) => c.status === "open").length : 0;
  const failed = data ? data.sources.filter((s) => s.status === "failed" || s.overdue).length : 0;
  const ok = !!data && pending === 0 && failed === 0 && data.cron.enabled && !data.cron.stale;
  const lastCheck = data?.cron.lastRunAt ?? null;

  return (
    <div className="space-y-4">
      <Card>
        {!data && !error && <p className="text-sm text-gray-500">檢查法規狀態中…</p>}
        {error && <p className="text-sm text-red-600">法規狀態載入失敗：{error}（要確認）</p>}
        {data && (
          <div className="flex flex-wrap items-start gap-4">
            <div className={`flex h-14 w-14 shrink-0 items-center justify-center rounded-full text-2xl ${ok ? "bg-green-100 text-green-700" : "bg-amber-100 text-amber-700"}`} aria-hidden>
              {ok ? "✓" : "!"}
            </div>
            <div className="min-w-0 flex-1">
              <h2 className="text-lg font-semibold text-gray-900">
                {ok ? "系統目前符合法規，不用處理" : `有 ${pending + failed} 項法規事項要確認`}
              </h2>
              <p className="mt-1 text-sm text-gray-600">
                系統自動追蹤 {data.sources.length} 部法規（勞動、勞健保、稅務等官方來源），每月自動檢查一次，有變動會通知管理員。
              </p>
              <dl className="mt-3 grid grid-cols-2 gap-3 text-sm sm:grid-cols-4">
                <div><dt className="text-gray-500">上次檢查</dt><dd className="font-medium tabular-nums">{lastCheck ? taipeiTime(lastCheck) : "尚未執行"}</dd></div>
                <div><dt className="text-gray-500">自動檢查</dt><dd className="font-medium">{data.cron.enabled ? (data.cron.stale ? "已開啟，但逾 3 天沒跑（要確認）" : "已開啟，每月自動跑") : "已關閉（要確認）"}</dd></div>
                <div><dt className="text-gray-500">追蹤法規</dt><dd className="font-medium tabular-nums">{data.sources.length} 部</dd></div>
                <div><dt className="text-gray-500">待確認</dt><dd className="font-medium tabular-nums">{pending} 項{failed > 0 ? `・檢查異常 ${failed} 部` : ""}</dd></div>
              </dl>
              {!ok && (
                <button type="button" className="mt-3 rounded-md bg-amber-600 px-3 py-2 text-sm font-medium text-white"
                  onClick={() => { setDetailOpen(true); setView("updates"); }}>
                  查看並處理待確認事項
                </button>
              )}
            </div>
          </div>
        )}
      </Card>

      <div>
        <button type="button" className="text-sm font-medium text-gray-700 underline" onClick={() => setDetailOpen((v) => !v)}>
          {detailOpen ? "收合詳細" : "看詳細（記假標準／算薪邏輯／法規更新紀錄）"}
        </button>
        {detailOpen && (
          <div className="mt-3 space-y-4">
            <Segmented options={LAW_TRACKING_VIEWS} value={view} onChange={setView} aria-label="法規詳細內容" className="w-full sm:w-auto" />
            {view === "leave" && <LeaveStandardsView />}
            {view === "payroll" && <PayrollLogicView />}
            {view === "updates" && (
              <>
                <SettingCheckView />
                <LawWatchPanel />
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
