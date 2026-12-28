"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { MonthPicker } from "@/components/MonthPicker";
import { EssExcelSheetTable } from "@/components/EssExcelSheetTable";
import { MyAttendanceStatementCard } from "@/components/MyAttendanceStatementCard";
import { Button, Card, InlineError, Pill, type PillTone } from "@/components/ess-ui";
import { peekMeCached, useEssState } from "@/lib/ess-state";
import { canSkipReviewList } from "@/lib/review-list-gate";
import { getRequests, type LeaveRequest } from "@/lib/ess-api";
import { todayKey } from "@/lib/ess-format";
import { findNoPunchDates, isRequestsForbidden, noPunchSummary } from "@/lib/sheet-no-punch";
import {
  getMyAttendanceSheet,
  listAttendanceSheets,
  patchAttendanceSheetDay,
  submitAttendanceSheet,
  dayAnomalyText,
  friendlyError,
  mergeDayPatch,
  unacknowledgedErrors,
  currentSheetPeriod,
  SHEET_STATUS_LABEL,
  SHEET_TIME_ZONE,
  type SheetView,
  type SheetListItem,
  type SheetDayPatch,
} from "@/lib/attendance-sheets-api";

/**
 * 本人已核准的申請單（「無打卡紀錄」判斷用：請假、在家工作、補卡、出差／公出）：讀取中＝先不標；
 * 讀不到（403 以外的錯誤）＝這次整張不標。
 */
type ApprovedState = { status: "loading" } | { status: "failed" } | { status: "ready"; requests: LeaveRequest[] };

function fmtDateTime(iso: string | null): string {
  if (!iso) return "—";
  return new Date(iso).toLocaleString("zh-TW", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
}

const STATUS_TONE: Record<SheetView["status"], PillTone> = {
  draft: "gray",
  submitted: "amber",
  manager_reviewed: "blue",
  approved: "green",
  locked: "gray",
  returned: "red",
};

/** 狀態說明（業主原則：狀態要看得懂）：滑鼠移到狀態上顯示，手機另在狀態列下方寫成一行小字。 */
const STATUS_HELP: Record<SheetView["status"], string> = {
  draft: "還沒送出：確認每天的紀錄、補填內容後按最下方「送出」。",
  submitted: "已送出，等主管審核；審核期間不能修改。",
  manager_reviewed: "主管已審核，等人事覆核。",
  approved: "人事已核准，這個月的出勤已確定。",
  locked: "已鎖定（薪資已結算），不能再修改；有問題請洽人事。",
  returned: "被退回：請依退回原因修改後，再按最下方「送出」。",
};

export default function AttendanceSheetPage() {
  const { me } = useEssState();
  // 預設月份用台北時間、在元件裡算（模組層只算一次又是 UTC：每月 1 日台北 00:00–07:59 會跑到上個月）。
  const [period, setPeriod] = useState(() => currentSheetPeriod());
  const [sheet, setSheet] = useState<SheetView | null>(null);
  // 租戶時區（起／迄時鐘；2026-12-11 驗收：不用瀏覽器時區）。
  const [tz, setTz] = useState<string | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  // null = 尚未載入；[] = 載入完成但沒有（或非主管、403 → 隱藏區塊）
  const [pending, setPending] = useState<SheetListItem[] | null>(null);
  const [approved, setApproved] = useState<ApprovedState>({ status: "loading" });

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await getMyAttendanceSheet(period);
      setSheet(res.sheet);
      if (res.timezone) setTz(res.timezone);
      setError(null);
    } catch (err) {
      setError(friendlyError(err, "載入出勤月表失敗"));
      setSheet(null);
    } finally {
      setLoading(false);
    }
  }, [period]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    let active = true;
    // /me 明確說不是任何部門主管 → 後端 scope=mine 必定只回本人（頁面又濾掉本人）→ 不必打（lib/review-list-gate.ts）。
    // /me 還沒回來或拿不到 → 照常抓。AuthGate 在畫頁面前已等過 /me，這裡同步讀快取即可。
    if (canSkipReviewList(peekMeCached())) {
      setPending([]);
      return;
    }
    // scope=mine：HR／會計在員工端也只列本人＋所管部門的月表（不再列全公司、誤核到別人的）。
    listAttendanceSheets({ period, status: "submitted", scope: "mine" })
      .then((res) => {
        if (active) setPending(res.sheets);
      })
      .catch(() => {
        // 讀取失敗一律視為隱藏區塊，不當成錯誤顯示。
        if (active) setPending([]);
      });
    return () => {
      active = false;
    };
  }, [period]);

  // 「無打卡紀錄」要排除已核准的請假／在家工作／補卡／出差公出：月表日資料是快照，快照之後才核准的單子
  // 在月表上看不到，所以讀一次本人所有已核准的單（不分月份、不分種類，由 lib/sheet-no-punch.ts 挑種類比對日期）。
  useEffect(() => {
    let active = true;
    getRequests({ scope: "mine", status: "approved" })
      .then((res) => {
        if (!active) return;
        setApproved(Array.isArray(res?.requests) ? { status: "ready", requests: res.requests } : { status: "failed" });
      })
      .catch((err) => {
        if (!active) return;
        // 403＝員工端「申請」分頁沒開，這個人送不了申請單 → 當作沒有核准單；其他錯誤 → 這次整張不標（避免誤標）。
        setApproved(isRequestsForbidden(err) ? { status: "ready", requests: [] } : { status: "failed" });
      });
    return () => {
      active = false;
    };
  }, []);

  // 身分類別（GET /me）：只有固定上班日的人（正職、約聘）才標。/me 還沒回來、失敗，或登入身分不是這張月表的本人
  // → undefined → 整張不標（工讀／兼職一週只來幾天，平日沒打卡很正常；不知道就寧可不標）。
  const employmentType = me && sheet && me.id === sheet.employeeId ? me.employmentType : undefined;

  // 整天沒打卡又沒請假／在家／補卡／出差公出的上班日（只在本人月表標；後台、主管審核頁、匯出、列印都不標）。
  const noPunchDates = useMemo(
    () =>
      sheet && approved.status === "ready"
        ? findNoPunchDates(sheet, { today: todayKey(SHEET_TIME_ZONE), requests: approved.requests, employmentType })
        : [],
    [sheet, approved, employmentType],
  );

  async function handlePatchDay(date: string, patch: SheetDayPatch) {
    if (!sheet) return;
    try {
      const res = await patchAttendanceSheetDay(sheet.id, date, patch);
      if (patch.dinnerTaken !== undefined || patch.projectId !== undefined) {
        // 專案改了要重抓（專案名稱由伺服器帶）。
        // 晚餐改的是結算輸入：伺服器已重算當天加班與整月異常，重新抓整張表（不閃整頁載入）。
        const fresh = await getMyAttendanceSheet(period);
        setSheet(fresh.sheet);
      } else {
        setSheet((prev) =>
          prev ? { ...prev, days: prev.days.map((d) => (d.date === date ? mergeDayPatch(d, res.day) : d)) } : prev,
        );
      }
      setError(null);
    } catch (err) {
      setError(friendlyError(err, "更新失敗"));
      throw err;
    }
  }

  const editable = sheet ? sheet.status === "draft" || sheet.status === "returned" : false;
  const blockers = sheet ? unacknowledgedErrors(sheet) : [];
  const noPunchText = noPunchSummary(noPunchDates, editable);

  async function onSubmit() {
    if (!sheet) return;
    setSubmitting(true);
    setMessage(null);
    setError(null);
    try {
      await submitAttendanceSheet(sheet.id);
      await load(); // submit 只回 {id,status,managerEmpId}，重新 GET 換回完整 SheetView
      setMessage("已送出，等待主管審核");
    } catch (err) {
      setError(friendlyError(err, "送出失敗"));
    } finally {
      setSubmitting(false);
    }
  }

  // scope=mine 的名單一律含本人：自己送出的月表不能自己審（API 會 403），從「待我審核」排除。
  // 同時比對登入身分與本人月表：月表載入失敗或清單先回來時也不會列出自己。
  const reviewable = (pending ?? []).filter((row) => row.employeeId !== me?.id && row.employeeId !== sheet?.employeeId);

  return (
    <div className="space-y-4">
      {/* 已核准／鎖定（或薪資單已定案）的月份：上方放跟後台同一份的出勤統計表，可下載 PDF／Excel。 */}
      <MyAttendanceStatementCard period={period} />
      {reviewable.length > 0 && (
        <p role="status" className="rounded-xl bg-amber-50 px-4 py-2 text-sm text-amber-800">
          你有 <strong>{reviewable.length}</strong> 張出勤月表待審核，在本頁最下方「待我審核」。
        </p>
      )}
      <Card>
        <div className="no-print mb-4 flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
          <p className="text-sm text-gray-500">
            每月出勤自動彙整，補填內容／備註／待確認說明後送出，經主管與人事覆核後鎖定。
          </p>
          <MonthPicker value={period} onChange={setPeriod} disabled={loading} />
        </div>

        {sheet && (
          <div className="no-print mb-4 flex flex-wrap items-center gap-2 rounded-xl bg-gray-50 px-4 py-3 text-sm">
            <Pill tone={STATUS_TONE[sheet.status]} title={STATUS_HELP[sheet.status]}>
              {SHEET_STATUS_LABEL[sheet.status]}
            </Pill>
            {sheet.status === "returned" && sheet.returnReason && (
              <span className="text-red-600">退回原因：{sheet.returnReason}</span>
            )}
            {/* 只列已經發生的關卡（還沒發生的不再顯示一排「—」）。 */}
            {sheet.submittedAt && <span className="text-gray-400">送出 {fmtDateTime(sheet.submittedAt)}</span>}
            {sheet.managerReviewedAt && <span className="text-gray-400">主管審 {fmtDateTime(sheet.managerReviewedAt)}</span>}
            {sheet.approvedAt && <span className="text-gray-400">核准 {fmtDateTime(sheet.approvedAt)}</span>}
            {sheet.lockedAt && <span className="text-gray-400">鎖定 {fmtDateTime(sheet.lockedAt)}</span>}
            <p className="w-full text-xs text-gray-500">{STATUS_HELP[sheet.status]}</p>
          </div>
        )}

        {error && <InlineError className="no-print mb-3">{error}</InlineError>}
        {message && <p className="no-print mb-3 text-sm text-green-600">{message}</p>}

        {loading ? (
          <p className="text-sm text-gray-400">載入中…</p>
        ) : sheet ? (
          <>
            {/* 2026-12-11 業主：員工端只顯示公司 Excel 欄位（A:J）；異常標籤、超額、ⓘ、月加班警示只在後台。 */}
            <EssExcelSheetTable sheet={sheet} editable={editable} onPatchDay={handlePatchDay} tz={tz} sparse={me?.sparseDays === true} />
            {/* 異常區（月份級異常、無打卡摘要、送出前檢查、送出鈕）整塊不印：印出來的出勤統計表跟 10/12 改版前一樣。 */}
            <div className="no-print mt-4 space-y-2">
              {noPunchText && (
                <p className="no-print rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-800">
                  {noPunchText}
                </p>
              )}
              {editable && blockers.length > 0 && (
                <div className="no-print rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-800">
                  <p className="mb-1 font-medium">送出前請先在表格中說明以下待確認項目：</p>
                  <ul className="list-disc space-y-0.5 pl-4">
                    {blockers.map((b, i) => (
                      <li key={`${b.date}-${i}`}>
                        {b.date}：{dayAnomalyText(b.anomaly)}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {editable && (
                <Button
                  className="no-print"
                  onClick={() => void onSubmit()}
                  disabled={blockers.length > 0}
                  loading={submitting}
                >
                  {submitting ? "送出中…" : "送出"}
                </Button>
              )}
              {/* 送出鈕按不下去時，原因寫在按鈕旁（不用往上找）。 */}
              {editable && blockers.length > 0 && (
                <p className="no-print text-xs text-amber-800">
                  還有 {blockers.length} 項待確認沒填說明，所以不能送出：點表格中標 ● 的日期，填「待確認說明」。
                </p>
              )}
            </div>
          </>
        ) : (
          <p className="text-sm text-gray-400">查無資料</p>
        )}
      </Card>

      {reviewable.length > 0 && (
        <Card title={`待我審核（${reviewable.length} 張）`} className="no-print">
          <div className="space-y-2">
            {reviewable.map((row) => (
              <Link
                key={row.id}
                href={`/ess/attendance-sheet/${row.id}`}
                className="flex flex-col gap-1 rounded-xl border border-gray-100 bg-gray-50 px-4 py-3 text-sm hover:bg-gray-100 sm:flex-row sm:items-center sm:justify-between"
              >
                <span className="font-medium text-gray-700">
                  {row.employeeNo ? `${row.employeeNo} · ${row.employeeName}` : row.employeeName}
                  {row.department && <span className="ml-2 text-gray-400">{row.department}</span>}
                </span>
                <span className="flex flex-wrap items-center gap-2 text-xs text-gray-500">
                  {row.anomalyCount.error > 0 && (
                    <span className="rounded-full bg-amber-100 px-2 py-0.5 text-amber-800" title="出勤異常（缺卡、遲到等），員工已逐項填說明，審核時請確認">待確認 {row.anomalyCount.error}</span>
                  )}
                  {row.anomalyCount.warn > 0 && (
                    <span className="rounded-full bg-amber-100 px-2 py-0.5 text-amber-700" title="提醒事項，不影響送出，審核時可參考">提醒 {row.anomalyCount.warn}</span>
                  )}
                  <span>送出 {fmtDateTime(row.submittedAt)}</span>
                  <span style={{ color: "var(--brand)" }}>審核 →</span>
                </span>
              </Link>
            ))}
          </div>
        </Card>
      )}
    </div>
  );
}
