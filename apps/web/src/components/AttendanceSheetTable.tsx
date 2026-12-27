"use client";

import { SHEET_MONEY_STRONG, sheetMoneySections } from "@/lib/attendance-sheet-money";
import { StickyTableScroll } from "@/components/StickyTableScroll";
import { formatMoney } from "@/lib/money";
import { hourlyRateText, overtimeBaseNote } from "@/lib/fixed-allowances-api";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Button } from "@/components/ess-ui";
import { fmtHm } from "@/lib/ess-format";
import { formatLeaveDurationMinutes, reformatLeaveSummary } from "@/lib/leave-duration";
import {
  SHEET_FILTER_TEXT,
  SPARSE_FILTER_TEXT,
  SHEET_SHOW_ALL_STORAGE_KEY,
  browserStorage,
  partitionSheetDays,
  readStoredFlag,
  writeStoredFlag,
  type SheetFilterScope,
} from "@/lib/attendance-day-filter";
import { sheetDayRuleNotes } from "@/lib/sheet-day-notes";
import {
  dayAnomalyText,
  hourlyDayAmount,
  friendlyError,
  hourlyDayRemark,
  hourlyRateRows,
  hourlySegmentsOf,
  otTierLabelsOf,
  visibleMonthAnomalies,
  type AnomalySeverity,
  type MonthAnomalyAudience,
  type SheetAnomaly,
  type SheetDayPatch,
  type SheetDayView,
  type SheetExpenseItem,
  type SheetHourlyLayout,
  type SheetMoney,
  type SheetTotals,
  type SheetView,
} from "@/lib/attendance-sheets-api";
import {
  HOURLY_PAPER_SUMMARY_COLUMNS,
  PAPER_EXPENSE_COLUMNS,
  hourlyPaperSummary,
  paperExpenseDate,
  paperExpenseSummary,
  paperExpenseTotals,
} from "@/lib/sheet-paper-summary";
import { NO_PUNCH_HINT, NO_PUNCH_LABEL } from "@/lib/sheet-no-punch";
import { sheetDayRowId } from "@/lib/sheet-focus";

/**
 * 出勤月表共用表格：ESS 自助填報頁與 Admin 審核頁共用同一份版面，靠 `editable`／
 * `showMoney` 兩個 flag 決定是否可編輯、是否顯示薪資試算卡。欄位順序對齊
 * docs/test/fixtures/attendance-115-06/README.md 描述的 Excel 版面（日期｜星期｜
 * 起｜迄｜請假｜前2小時｜超過2小時｜超過8小時｜內容｜外出／專案｜備註），異常欄是新增的。
 *
 * 2026-09-23：三個加班欄名改吃 `totals.otTierLabels`（M24，後端依規則的 tiers 產生）；
 * 多一欄「超額(另計)」（M1 月加班上限之外、改為另行給付的分鐘）；在家工作的日子
 * 在「內容」欄前面掛一個「在家」標籤（M2）。三者都與匯出的 xlsx 版面一致。
 *
 * 2026-10-11（0930 會議）：預設只顯示「有事的日子」（請假、加班、異常、手動註記／審核覆寫；
 * 判斷規則見 lib/attendance-day-filter.ts），平淡的正常出勤收起來，表格上方有「顯示全月」開關。
 * 月表合計、總計列與薪資試算一律是全月數字，不受過濾影響；列印時收起來的日子仍會印出
 * （`hidden print:table-row`），印出來的出勤統計表維持完整一個月。開關狀態用 localStorage
 * 記在各自的瀏覽器裡（`preferenceScope`：ESS 與後台各記各的），沒記憶一律預設關。
 *
 * 2026-10-12（教育訓練驗收）：
 *   • 月份級異常（月加班門檻、連續遲到、假單待簽核…）不屬於任何一天，用 `SheetMonthAnomalies` 顯示；
 *     `showMonthAnomalies` 有帶就放在表格上方（後台詳細頁、主管審核頁），員工本人頁放在頁面下方的異常區。
 *   • `noPunchDates`（只有員工本人月表傳）：整天沒打卡又沒請假／在家／出差公出的上班日，異常欄顯示琥珀色
 *     「無打卡紀錄」、預設顯示；不寫進 anomalies，不需要填說明、不擋送出（判斷規則見 lib/sheet-no-punch.ts）。
 *   • 兩者都只上畫面、不印（.no-print）：印出來的出勤統計表跟改版前一樣——無打卡的日子異常欄印「—」、
 *     列底色不變；後台也不會把「尚未設定薪資結構」這類內部訊息印在統計表上。
 */

const WEEKDAY_LABEL = ["日", "一", "二", "三", "四", "五", "六"];

function weekdayLabel(date: string): string {
  const parsed = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime())) return "—";
  return WEEKDAY_LABEL[parsed.getUTCDay()];
}

/** firstIn/lastOut 的實際格式（純 HH:MM 或完整 ISO）目前後端尚未定案，兩種都接。 */
function hhmm(value: string | null): string {
  if (!value) return "—";
  // ISO 一律轉當地時區顯示（原本 slice(11,16) 是 UTC，會比台北少 8 小時）；純 HH:MM 原樣
  return value.length > 5 && value.includes("T") ? fmtHm(value) : value;
}

function hours(minutes: number, digits = 1): string {
  return (minutes / 60).toFixed(digits);
}

function longMinutes(minutes: number): string {
  const sign = minutes < 0 ? "-" : "";
  const abs = Math.abs(minutes);
  return `${sign}${Math.floor(abs / 60)}時${abs % 60}分`;
}

function money(value: number): string {
  return formatMoney(value);
}

function moneyIfAvailable(value: number | undefined): string {
  return value == null ? "—" : money(value);
}

function minguoPeriod(period: string): { year: number; month: number } {
  const [y, m] = period.split("-").map(Number);
  return { year: (y || 1911) - 1911, month: m || 1 };
}

const SEVERITY_STYLE: Record<SheetAnomaly["severity"], string> = {
  error: "border border-amber-300 bg-amber-100 text-amber-900",
  warn: "border border-amber-200 bg-amber-100 text-amber-700",
  info: "border border-gray-200 bg-gray-100 text-gray-600",
};

/** 嚴重度的文字（給螢幕報讀；畫面上靠顏色區分，與日級異常一致）。 */
const SEVERITY_TEXT: Record<SheetAnomaly["severity"], string> = {
  error: "待確認",
  warn: "提醒",
  info: "資訊",
};

/**
 * 月累計加班警示（totals.overtimeMonthlyAlert＝已達的門檻小時數；門檻來自規則 monthlyAlertHours，
 * 預設 36／40／46）。顏色依小時數：≥46 紅（勞基法單月上限）、≥40 橘、其餘琥珀。
 */
function alertStyle(alert: SheetTotals["overtimeMonthlyAlert"]): string {
  if (alert === "none") return "bg-gray-100 text-gray-500";
  const hours = Number(alert);
  if (hours >= 46) return "bg-amber-100 text-amber-900";
  if (hours >= 40) return "bg-orange-100 text-orange-700";
  return "bg-amber-100 text-amber-700";
}

function alertLabel(alert: SheetTotals["overtimeMonthlyAlert"]): string {
  if (alert === "none") return "未達門檻";
  return Number(alert) >= 46 ? `已達 ${alert} 小時上限` : `已達 ${alert} 小時`;
}

function rowTone(day: SheetDayView, noPunch = false): string {
  if (day.anomalies.some((a) => a.severity === "error")) return "bg-amber-50/70";
  if (day.anomalies.some((a) => a.severity === "warn")) return "bg-amber-50/70";
  // 「無打卡紀錄」只是畫面上的提示：琥珀底只上螢幕，列印維持原本（只標上班日，原本沒有底色）。
  if (noPunch) return "bg-amber-50/70 print:bg-transparent";
  if (day.dayType !== "workday") return "bg-gray-50";
  return "";
}

/**
 * 月份級異常區塊（2026-10-12）：配色與日級異常一致（error 紅、warn 琥珀、info 灰），顯示 API 的中文 message
 * （空白時用代碼對照的中文）。不需要說明、不擋送出。`audience="ess"`（員工端）不顯示只有 HR 能處理的項目
 * （未設定薪資結構）。只上畫面、列印不印（.no-print）：出勤統計表的列印版面維持改版前的樣子，後台「尚未設定
 * 薪資結構」這類內部訊息也不會印出去。沒有要顯示的就整塊不出現。
 */
export function SheetMonthAnomalies({
  anomalies,
  audience,
  severity,
  hrefFor,
}: {
  anomalies: SheetView["monthAnomalies"] | null | undefined;
  audience: MonthAnomalyAudience;
  /** 只顯示這個嚴重度（後台狀態藥丸「需處理／提醒」點進來時）；不帶＝全部。 */
  severity?: AnomalySeverity | null;
  /** 項目可處理的頁面（lib/sheet-focus monthAnomalyHref）；回 null＝只顯示文字。 */
  hrefFor?: (code: string) => string | null;
}) {
  const items = visibleMonthAnomalies(anomalies, audience).filter((i) => !severity || i.severity === severity);
  if (items.length === 0) return null;
  return (
    <section aria-label="本月待確認" className="no-print rounded-xl border border-gray-100 p-3">
      <p className="mb-2 text-xs font-medium text-gray-500">本月待確認</p>
      <ul className="space-y-1.5">
        {items.map((item, i) => (
          <li key={`${item.code}-${i}`} className={`rounded-lg px-3 py-2 text-xs font-medium ${SEVERITY_STYLE[item.severity]}`}>
            <span className="sr-only">{SEVERITY_TEXT[item.severity]}：</span>
            {item.text}
            {(() => {
              const href = hrefFor?.(item.code) ?? null;
              return href ? (
                <a href={href} className="ml-2 underline hover:opacity-80" aria-label={`前往處理：${item.text}`}>
                  前往處理 →
                </a>
              ) : null;
            })()}
          </li>
        ))}
      </ul>
    </section>
  );
}

export function AttendanceSheetTable({
  sheet,
  editable,
  showMoney,
  onPatchDay,
  preferenceScope,
  showMonthAnomalies,
  noPunchDates,
  showColumnNotes,
}: {
  sheet: SheetView;
  editable: boolean;
  showMoney: boolean;
  onPatchDay?: (date: string, patch: SheetDayPatch) => void | Promise<void>;
  /**
   * 「顯示全月」開關的記憶範圍：員工前台 `"ess"`、後台 `"admin"` 各記各的。
   * 不帶就不記憶（每次載入都預設關）。
   */
  preferenceScope?: SheetFilterScope;
  /**
   * 在表格上方（列印抬頭之後）顯示月份級異常：後台詳細頁 `"admin"`、主管審核頁 `"ess"`。
   * 不帶＝不顯示（員工本人頁自己放在頁面下方的異常區）。
   */
  showMonthAnomalies?: MonthAnomalyAudience;
  /**
   * 「無打卡紀錄」的日期（lib/sheet-no-punch.ts 算好；只有員工本人月表傳）。不帶＝不標
   * （後台、主管審核頁、核准快照）。標了的日子異常欄顯示琥珀色標籤、預設顯示，不需要說明、不擋送出。
   */
  noPunchDates?: ReadonlySet<string> | null;
  /**
   * 表頭與合計／金額卡的 ⓘ 計算說明（`totals.columnNotes`，API 依租戶規則產生）。
   * 2026-12-11 業主：只在後台月表開啟；員工端（/ess）不帶＝不顯示。
   */
  showColumnNotes?: boolean;
}) {
  const { year, month } = minguoPeriod(sheet.period);
  const notes = showColumnNotes ? (sheet.totals.columnNotes ?? null) : null;
  const [overrideOpenFor, setOverrideOpenFor] = useState<string | null>(null);
  const tierLabels = otTierLabelsOf(sheet.totals);
  // 版型分流（2026-12-28）：時薪／兼職用 1-8 欄位；正職月薪用李瓊英紙本欄位
  //（日期/星期/起/迄/請假/加班/超過2/內容/外出），後台功能欄放紙本欄位之後。
  const hourly =
    sheet.layoutKind === "hourly" ||
    (sheet.layoutKind == null && (sheet.hourlyLayout?.payMethod === "hourly" || sheet.sparseDays === true))
      ? (sheet.hourlyLayout ?? null)
      : null;
  const showTier3 = (sheet.totals.otTier3 ?? 0) > 0;
  const columnCount = hourly ? HOURLY_COLUMNS.length + 5 + (showTier3 ? 1 : 0) : 13;

  // 「顯示全月」：初始一律關；掛載後才讀 localStorage（不在 useState 初始值讀，避免 SSR 與掛載後內容對不上）。
  // 只在使用者按開關時寫回，不在 effect 裡寫——避免 StrictMode 重複執行時用預設值蓋掉原本的記憶。
  const storageKey = preferenceScope ? SHEET_SHOW_ALL_STORAGE_KEY[preferenceScope] : null;
  const [showAll, setShowAll] = useState(false);
  useEffect(() => {
    if (storageKey) setShowAll(readStoredFlag(browserStorage(), storageKey));
  }, [storageKey]);

  function changeShowAll(next: boolean) {
    setShowAll(next);
    if (storageKey) writeStoredFlag(browserStorage(), storageKey, next);
  }

  // 「無打卡紀錄」的日子跟其他有事的日子一樣預設顯示（不被「顯示全月」收起）。
  const partition = useMemo(
    () =>
      partitionSheetDays(
        sheet.days,
        showAll,
        noPunchDates && noPunchDates.size > 0 ? (day) => ({ noPunch: noPunchDates.has(day.date) }) : undefined,
        sheet.sparseDays === true,
      ),
    [sheet.days, sheet.sparseDays, showAll, noPunchDates],
  );

  async function patch(date: string, value: SheetDayPatch) {
    if (!onPatchDay) return;
    await onPatchDay(date, value);
  }

  return (
    <div className="print-sheet space-y-4">
      <div className="print-sheet-header">
        亞斯特設計顧問有限公司／{year}年{month}月 出勤統計表－{sheet.employeeName}
      </div>

      {showMonthAnomalies && <SheetMonthAnomalies anomalies={sheet.monthAnomalies} audience={showMonthAnomalies} />}

      {partition.total > 0 && (
        <div className="no-print flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
          <label className="inline-flex min-h-11 cursor-pointer items-center gap-2 text-gray-700 sm:min-h-9">
            <input
              type="checkbox"
              role="switch"
              checked={showAll}
              onChange={(event) => changeShowAll(event.target.checked)}
              className="h-5 w-5 cursor-pointer rounded accent-[var(--brand)]"
            />
            <span className="font-medium">{SHEET_FILTER_TEXT.showAll(partition.total)}</span>
          </label>
          {!showAll && partition.hiddenCount > 0 && (
            <span className="text-gray-500" aria-live="polite">
              {(sheet.sparseDays ? SPARSE_FILTER_TEXT : SHEET_FILTER_TEXT).hidden(partition.hiddenCount)}
            </span>
          )}
        </div>
      )}

      <StickyTableScroll className="rounded-lg border border-gray-200 bg-white">
        {/* 最小寬 900px（原 1180px）：內容／外出／備註欄可換行，1280px 桌機後台不需左右捲動；手機仍可橫捲。 */}
        <table className="w-full min-w-[900px] text-left text-[13px] leading-[1.4] text-gray-900">
          <thead>
            {hourly ? (
              <HourlyHeader layout={hourly} tierLabels={tierLabels} showTier3={showTier3} notes={notes} />
            ) : (
            <tr className="border-b border-gray-200 bg-gray-50 text-xs font-medium text-gray-600">
              {/* 紙本欄位（李瓊英出勤支出統計表）：日期/星期/起/迄/請假/加班/超過2/內容/外出 */}
              <th className="py-2 pl-3 pr-2">日期</th>
              <th className="py-2 pr-2">星期</th>
              <th className="py-2 pr-2">起<ColumnNote text={notes?.firstIn} /></th>
              <th className="py-2 pr-2">迄<ColumnNote text={notes?.lastOut} /></th>
              <th className="min-w-[110px] py-2 pr-2">請假<ColumnNote text={notes?.leave} /></th>
              <th className="py-2 pr-2 text-right">加班<ColumnNote text={notes?.otTier1} /></th>
              <th className="py-2 pr-2 text-right">超過2<ColumnNote text={notes?.otTier2} /></th>
              <th className="min-w-[150px] py-2 pr-2">內容<ColumnNote text={notes?.dinner} /></th>
              <th className="min-w-[120px] py-2 pr-2">外出</th>
              {/* 後台功能欄（紙本沒有，放在紙本欄位之後） */}
              <th className="border-l border-gray-200 py-2 pr-2 text-right">{tierLabels[2]}<ColumnNote text={notes?.otTier3} /></th>
              <th className="py-2 pr-2 text-right" title={notes ? undefined : "超過月加班上限、改為另行給付的時數"}>
                超額(另計)<ColumnNote text={notes?.beyondCap} />
              </th>
              <th className="py-2 pr-2">備註</th>
              <th className="py-2 pr-3">待確認<ColumnNote text={notes?.anomalies} /></th>
            </tr>
            )}
          </thead>
          <tbody>
            {partition.entries.map(({ item: day, hidden }) => (
              <DayRow
                key={day.date}
                hourly={hourly}
                money={showMoney ? sheet.money : null}
                showTier3={showTier3}
                day={day}
                hidden={hidden}
                noPunch={noPunchDates?.has(day.date) ?? false}
                editable={editable}
                // 晚餐改的是結算輸入（加班分鐘會變）：核准後數字已凍結，只剩唯讀標籤。
                dinnerEditable={editable && sheet.status !== "approved" && sheet.status !== "locked"}
                overridePopoverOpen={overrideOpenFor === day.date}
                onOpenOverride={() => setOverrideOpenFor(day.date)}
                onCloseOverride={() => setOverrideOpenFor((cur) => (cur === day.date ? null : cur))}
                onPatch={(value) => patch(day.date, value)}
              />
            ))}
            {partition.total === 0 && (
              <tr>
                <td colSpan={columnCount} className="py-6 text-center text-gray-400">
                  本期尚無資料
                </td>
              </tr>
            )}
            {partition.total > 0 && partition.visibleCount === 0 && (
              <tr className="print:hidden">
                <td colSpan={columnCount} className="px-4 py-8 text-center">
                  <p className="text-sm font-medium text-gray-600">{SHEET_FILTER_TEXT.emptyTitle}</p>
                  <p className="mt-1 text-xs text-gray-400">{SHEET_FILTER_TEXT.emptyHint(partition.total)}</p>
                </td>
              </tr>
            )}
          </tbody>
          {!hourly && partition.total > 0 && (
            <tfoot>
              <tr className="border-t border-gray-200 bg-gray-50 text-[13px] font-semibold tabular-nums text-gray-900">
                <td className="py-2 pl-3 pr-2" colSpan={4}>合計</td>
                <td className="py-2 pr-2">{hours(sheet.totals.leaveMinutes)}</td>
                <td className="py-2 pr-2 text-right">{hours(sheet.totals.otTier1)}</td>
                <td className="py-2 pr-2 text-right">{hours(sheet.totals.otTier2)}</td>
                <td className="py-2 pr-2" />
                <td className="py-2 pr-2" />
                <td className="border-l border-gray-200 py-2 pr-2 text-right">{hours(sheet.totals.otTier3)}</td>
                <td className="py-2 pr-2 text-right">{hours(sheet.totals.overtimeBeyondCapMinutes ?? 0)}</td>
                <td className="py-2 pr-2" />
                <td className="py-2 pr-3" />
              </tr>
            </tfoot>
          )}
        </table>
      </StickyTableScroll>

      <SummaryRow
        totals={sheet.totals}
        tierLabels={hourly ? tierLabels : ["加班", "超過2", tierLabels[2]]}
        notes={notes}
        outingMinutes={sheet.days.reduce((sum, day) => sum + day.outingMinutes, 0)}
      />

      {!hourly && showMoney && sheet.money && (
        <PaperSummary sheet={sheet} money={sheet.money} />
      )}

      {hourly && (
        <HourlyTotals layout={hourly} days={sheet.days} money={showMoney ? sheet.money : null} showMoney={showMoney} />
      )}

      {/* 時薪／兼職紙本下方（張祐婷紙本）：薪資列（姓名/薪資/勞保/健保/加班/請假/加給/實領）＋支出／薪資+支出＋備註。 */}
      {hourly && showMoney && sheet.money && (
        <HourlyPaperSummary sheet={sheet} money={sheet.money} layout={hourly} />
      )}

      {/* 紙本支出明細（日期/金額/內容(單價含稅)/專案名稱）：後台看得到金額的視圖、API 有帶才畫（主管審核頁 showMoney=false 不畫）。 */}
      {showMoney && sheet.expenseItems && <PaperExpenseTable items={sheet.expenseItems} />}

      {showMoney &&
        (sheet.money ? (
          <MoneyCard money={sheet.money} tierLabels={tierLabels} notes={notes} />
        ) : (
          <div className="rounded-xl border border-gray-100 bg-gray-50 p-4 text-sm text-gray-400">
            此帳號無薪資試算權限，或本表尚未計算薪資
          </div>
        ))}
    </div>
  );
}

/** 正職紙本主欄（李瓊英出勤支出統計表）；後台功能欄（超過8小時、超額、備註、待確認）接在右邊。 */
export const FULLTIME_COLUMNS = ["日期", "星期", "起", "迄", "請假", "加班", "超過2", "內容", "外出"] as const;

/** 時薪制版型的主欄（業主時薪 Excel 順序）；後台功能欄（請假、超過8小時、超額、外出、備註、異常）接在右邊。 */
export const HOURLY_COLUMNS = ["日期", "星期", "起", "迄", "1-8", "9-10", "11-12", "金額", "備註"] as const;

/** 時薪制版型表頭：三個時數欄名依規則（layout.labels），其餘照 HOURLY_COLUMNS。 */
function HourlyHeader({
  layout,
  tierLabels,
  showTier3,
  notes,
}: {
  layout: SheetHourlyLayout;
  tierLabels: [string, string, string];
  showTier3: boolean;
  notes: ColumnNotes;
}) {
  const [l1, l2, l3] = layout.labels;
  const th = "py-2 pr-2";
  return (
    <tr className="border-b border-gray-200 bg-gray-50 text-xs font-medium text-gray-600">
      <th className="py-2 pl-3 pr-2">日期</th>
      <th className={th}>星期</th>
      <th className={th}>起<ColumnNote text={notes?.firstIn} /></th>
      <th className={th}>迄<ColumnNote text={notes?.lastOut} /></th>
      <th className={`${th} text-right`}>{l1}<ColumnNote text={notes?.hourlyWage} /></th>
      <th className={`${th} text-right`}>{l2}<ColumnNote text={notes?.otTier1} /></th>
      <th className={`${th} text-right`}>{l3 === "—" ? "" : l3}<ColumnNote text={notes?.otTier2} /></th>
      <th className={`${th} text-right`}>金額</th>
      <th className={th}>備註<ColumnNote text={notes?.dinner} /></th>
      <th className={`${th} border-l border-gray-200`}>請假／假別<ColumnNote text={notes?.leave} /></th>
      {showTier3 && <th className={`${th} text-right`}>{tierLabels[2]}<ColumnNote text={notes?.otTier3} /></th>}
      <th className={`${th} text-right`} title={notes ? undefined : "超過月加班上限、改為另行給付的時數"}>
        超額(另計)<ColumnNote text={notes?.beyondCap} />
      </th>
      <th className={th}>外出／專案</th>
      <th className={th}>附註</th>
      <th className="py-2 pr-3">待確認<ColumnNote text={notes?.anomalies} /></th>
    </tr>
  );
}

/** 時薪制版型的總時數與費率列（「1-8小時｜200」「9-10小時｜268」…；金額只在看得到金額時顯示）。 */
function HourlyTotals({
  layout,
  days,
  money: m,
  showMoney,
}: {
  layout: SheetHourlyLayout;
  days: SheetDayView[];
  money: SheetMoney | null;
  showMoney: boolean;
}) {
  const sum = (f: (d: SheetDayView) => number) => days.reduce((acc, d) => acc + f(d), 0);
  const totals: Array<[string, number]> = [
    [layout.labels[0], sum((d) => hourlySegmentsOf(layout, d)[0])],
    [layout.labels[1], sum((d) => hourlySegmentsOf(layout, d)[1])],
    ...(layout.labels[2] !== "—" ? [[layout.labels[2], sum((d) => hourlySegmentsOf(layout, d)[2])] as [string, number]] : []),
  ];
  const rates = hourlyRateRows(layout, m);
  const segHours = totals.map(([, minutes]) => minutes / 60);
  return (
    <div className="grid gap-3 md:grid-cols-2" aria-label="時薪制總時數與費率">
      <div className="rounded-xl bg-slate-50 p-4">
        <p className="text-xs text-slate-500">總時數</p>
        <dl className="mt-1 grid grid-cols-4 gap-2 text-sm">
          {totals.map(([label, minutes]) => (
            <div key={label}>
              <dt className="text-xs text-slate-500">{label}</dt>
              <dd className="font-semibold tabular-nums text-slate-900">{Number((minutes / 60).toFixed(2))}</dd>
            </div>
          ))}
        </dl>
      </div>
      <div className="rounded-xl bg-slate-50 p-4">
        <p className="text-xs text-slate-500">費率（時薪 × 倍率）</p>
        <table className="mt-1 text-sm">
          <tbody>
            {rates.map((r) => (
              <tr key={r.label}>
                <th scope="row" className="pr-4 text-left font-normal text-slate-600">{r.label}</th>
                <td className="pr-3 text-right font-semibold tabular-nums text-slate-900">
                  {r.text ?? (showMoney && r.amount != null ? money(r.amount) : "—")}
                </td>
                <td className="text-xs text-slate-500">{r.text ? "" : `×${r.multiplier}`}</td>
                <td className="pl-3 text-right tabular-nums text-slate-700">
                  {showMoney && r.amount != null && segHours[rates.indexOf(r)] != null
                    ? `小計 ${money(Math.round(segHours[rates.indexOf(r)] * r.amount))}`
                    : ""}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/** 「1-8」欄 tooltip：實際工時／加班分鐘（未捨去）。 */
export function dayActualMinutesTitle(day: Pick<SheetDayView, "workedMinutes" | "overtime">): string {
  return `實際工時 ${day.workedMinutes} 分（加班 ${day.overtime.effective} 分；表上時數依規則捨去）`;
}

function DayRow({
  hourly,
  money,
  showTier3,
  day,
  hidden,
  noPunch,
  editable,
  dinnerEditable,
  overridePopoverOpen,
  onOpenOverride,
  onCloseOverride,
  onPatch,
}: {
  /** 時薪制版型（有＝照時薪 Excel 欄位排）。 */
  hourly?: SheetHourlyLayout | null;
  money?: SheetMoney | null;
  /** 時薪制版型：本月有第 3 段加班時才多一欄（功能欄區）。 */
  showTier3?: boolean;
  day: SheetDayView;
  /** 晚餐切換（approved／locked 不能改）。 */
  dinnerEditable: boolean;
  /** 沒事的日子且沒開「顯示全月」：畫面上收起來，列印時仍印出（維持完整一個月）。 */
  hidden: boolean;
  /** 員工本人月表的「無打卡紀錄」（琥珀色標籤；不需要說明）。 */
  noPunch: boolean;
  editable: boolean;
  overridePopoverOpen: boolean;
  onOpenOverride: () => void;
  onCloseOverride: () => void;
  onPatch: (patch: SheetDayPatch) => Promise<void>;
}) {
  const hasOverride = day.overtime.override != null;
  const beyondCap = day.overtime.beyondCap ?? 0;
  const rowClass = `scroll-mt-24 border-b border-gray-100 align-top ${rowTone(day, noPunch) || "hover:bg-gray-50"}${hidden ? " hidden print:table-row" : ""}`;
  const overtimeExtras = (
    <>
      {hasOverride && (
        <div className="mt-0.5 text-[11px] font-normal text-blue-600" title={day.overtime.overrideReason ?? ""}>
          系統 {hours(day.overtime.computed)}→{hours(day.overtime.effective)}
        </div>
      )}
      {day.overtime.pricing && (
        <div
          className={`mt-0.5 whitespace-nowrap text-[11px] font-normal ${day.overtime.pricing.basis === "alternative" ? "text-violet-600" : "text-gray-500"}`}
          title="例假／國定假日出勤：薪資取「法定一日工資」與分段計價較高者，三欄顯示實際計價的時數"
        >
          {day.overtime.pricing.label}
        </div>
      )}
      {editable && (
        <button
          type="button"
          onClick={overridePopoverOpen ? onCloseOverride : onOpenOverride}
          className="ml-1 align-top text-xs text-gray-400 hover:text-gray-700"
          title="覆寫加班時數"
        >
          ✎
        </button>
      )}
      {overridePopoverOpen && <OverridePopover day={day} onClose={onCloseOverride} onPatch={onPatch} />}
    </>
  );
  const leaveCell = (
    <td className="py-2 pr-2">
      {day.leaveMinutes > 0 ? (
        <span>
          <span className="whitespace-nowrap">{formatLeaveDurationMinutes(day.leaveMinutes)}</span>
          {day.leaveSummary && <span className="ml-1 text-gray-500">{reformatLeaveSummary(day.leaveSummary)}</span>}
        </span>
      ) : (
        <span className="text-gray-300">—</span>
      )}
    </td>
  );
  const beyondCapCell = (
    <td
      className={`py-2 pr-2 text-right tabular-nums ${beyondCap > 0 ? "font-medium text-orange-600" : "text-gray-300"}`}
      title={beyondCap > 0 ? "超過月加班上限，這些時數不計加班費，改另行給付" : undefined}
    >
      {beyondCap > 0 ? hours(beyondCap) : "—"}
    </td>
  );
  const contentCell = (
    <td className="py-2 pr-2">
      {day.wfh && (
        <span className="mr-1 rounded-full border border-sky-200 bg-sky-50 px-1.5 py-0.5 text-[11px] text-sky-700">
          在家
        </span>
      )}
      <DinnerToggle day={day} editable={dinnerEditable} onPatch={onPatch} />
      <InlineTextCell value={day.content} editable={editable} placeholder="內容" onSave={(v) => onPatch({ content: v })} />
    </td>
  );
  const outingCell = (
    <td className="py-2 pr-2">
      <InlineTextCell value={day.outingNote} editable={editable} placeholder="外出地點" onSave={(v) => onPatch({ outingNote: v })} />
      {day.projectName && <div className="mt-0.5 text-xs text-gray-400">專案：{day.projectName}</div>}
    </td>
  );
  const noteCell = (
    <td className="py-2 pr-2">
      <InlineTextCell value={day.note} editable={editable} placeholder="備註" onSave={(v) => onPatch({ note: v })} />
    </td>
  );
  const anomalyCell = (
    <td className="py-2 pr-3">
      <AnomalyCell day={day} noPunch={noPunch} editable={editable} onPatch={onPatch} />
      <DayRuleNotes day={day} />
    </td>
  );
  if (hourly) {
    const fig = hourly.days[day.date];
    const seg = hourlySegmentsOf(hourly, day);
    const holidayRemark = hourlyDayRemark(hourly, day.date);
    const hourCell = (minutes: number, extra?: ReactNode, title?: string) => (
      <td className="relative py-2 pr-2 text-right tabular-nums" title={title}>
        {minutes > 0 ? hours(minutes, 2).replace(/\.?0+$/, "") : <span className="text-gray-300">—</span>}
        {extra}
      </td>
    );
    // 欄位順序＝時薪 Excel：日期｜星期｜起｜迄｜1-8｜9-10｜11-12｜金額｜備註；之後是後台功能欄。
    return (
      <tr id={sheetDayRowId(day.date)} className={rowClass}>
        <td className="whitespace-nowrap py-2 pl-3 pr-2 tabular-nums">{day.date}</td>
        <td className="py-2 pr-2">{weekdayLabel(day.date)}</td>
        <td className="py-2 pr-2 tabular-nums">{hhmm(day.firstIn)}</td>
        <td className="py-2 pr-2 tabular-nums">{hhmm(day.lastOut)}</td>
        {/* 每日實際分鐘（2026-12-11 C7）：資料保留實際工時，後台滑過「1-8」看得到，日後補差額用。 */}
        {hourCell(seg[0], undefined, dayActualMinutesTitle(day))}
        {hourCell(seg[1], overtimeExtras)}
        {hourCell(seg[2])}
        <td className="py-2 pr-2 text-right tabular-nums">
          {(() => {
            const amt = hourlyDayAmount(hourly, day, money ?? null);
            return amt != null ? formatMoney(amt) : <span className="text-gray-300">—</span>;
          })()}
        </td>
        {holidayRemark || (fig?.earlyMorningMinutes ?? 0) > 0 ? (
          <td className="py-2 pr-2">
            {holidayRemark && <div className="mb-0.5 text-xs text-amber-700">{holidayRemark}</div>}
            {(fig?.earlyMorningMinutes ?? 0) > 0 && (
              <div className="mb-0.5 text-xs text-gray-500">凌晨加班 {Number(((fig?.earlyMorningMinutes ?? 0) / 60).toFixed(2))} 小時</div>
            )}
            {contentCell.props.children}
          </td>
        ) : (
          contentCell
        )}
        {leaveCell}
        {showTier3 && hourCell(day.overtime.tier3)}
        {beyondCapCell}
        {outingCell}
        {noteCell}
        {anomalyCell}
      </tr>
    );
  }
  // 正職紙本欄序：日期/星期/起/迄/請假/加班/超過2/內容/外出，之後是後台功能欄。
  const [, mm, dd] = day.date.split("-");
  const tierCell = (minutes: number, extra?: ReactNode) => (
    <td className="relative py-2 pr-2 text-right tabular-nums">
      {minutes > 0 ? hours(minutes) : <span className="text-gray-300">—</span>}
      {extra}
    </td>
  );
  return (
    <tr id={sheetDayRowId(day.date)} className={rowClass}>
      <td className="whitespace-nowrap py-2 pl-3 pr-2 tabular-nums" title={day.date}>{Number(mm)}/{Number(dd)}</td>
      <td className="py-2 pr-2">{weekdayLabel(day.date)}</td>
      <td className="py-2 pr-2 tabular-nums">{hhmm(day.firstIn)}</td>
      <td className="py-2 pr-2 tabular-nums">{hhmm(day.lastOut)}</td>
      {leaveCell}
      {tierCell(day.overtime.tier1, overtimeExtras)}
      {tierCell(day.overtime.tier2)}
      {contentCell}
      {outingCell}
      <td className="border-l border-gray-100 py-2 pr-2 text-right tabular-nums">
        {day.overtime.tier3 > 0 ? hours(day.overtime.tier3) : <span className="text-gray-300">—</span>}
      </td>
      {beyondCapCell}
      {noteCell}
      {anomalyCell}
    </tr>
  );
}

/**
 * 晚餐（2026-10-17）：公司規則「有用公司晚餐才扣」時，有出勤的日子可切換當天「晚餐」。改了伺服器會重算當天加班
 * （頁面重新載入整張表）。唯讀時只在有勾的日子顯示「晚餐」標籤；`source='manual'` 代表月表上手動改過（優先於打卡勾選）。
 */
export function DinnerToggle({
  day,
  editable,
  onPatch,
}: {
  day: SheetDayView;
  editable: boolean;
  onPatch: (patch: SheetDayPatch) => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const dinner = day.dinner;
  if (!dinner?.optIn || day.workedMinutes <= 0) return null;
  const taken = dinner.taken === true;
  const title =
    dinner.source === "manual" ? "月表手動設定（優先於下班打卡的勾選）" : dinner.source === "punch" ? "下班打卡時勾選" : "未填（不扣晚餐）";
  if (!editable) {
    return taken ? (
      <span title={title} className="mr-1 rounded-full border border-amber-200 bg-amber-50 px-1.5 py-0.5 text-[11px] text-amber-700">
        晚餐
      </span>
    ) : null;
  }
  async function toggle(next: boolean) {
    setBusy(true);
    setErr(null);
    try {
      await onPatch({ dinnerTaken: next });
    } catch (error) {
      setErr(friendlyError(error, "更新失敗"));
    } finally {
      setBusy(false);
    }
  }
  return (
    <span className="no-print mr-1 inline-flex items-center gap-1 align-middle text-[11px] text-gray-600" title={title}>
      <input
        type="checkbox"
        className="h-3.5 w-3.5"
        checked={taken}
        disabled={busy}
        onChange={(event) => void toggle(event.target.checked)}
        aria-label={`${day.date} 有用公司晚餐`}
      />
      晚餐{dinner.source === "manual" ? "（手動）" : ""}
      {err && <span className="text-red-600">{err}</span>}
    </span>
  );
}

export function InlineTextCell({
  value,
  editable,
  placeholder,
  onSave,
}: {
  value: string | null;
  editable: boolean;
  placeholder?: string;
  onSave: (value: string) => Promise<void>;
}) {
  const [buffer, setBuffer] = useState(value ?? "");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => setBuffer(value ?? ""), [value]);

  if (!editable) {
    return <span className={value ? "" : "text-gray-300"}>{value || "—"}</span>;
  }

  async function commit() {
    if (buffer === (value ?? "")) return;
    setBusy(true);
    setErr(null);
    try {
      await onSave(buffer);
    } catch (error) {
      setErr(friendlyError(error, "更新失敗"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      <input
        value={buffer}
        placeholder={placeholder}
        disabled={busy}
        onChange={(event) => setBuffer(event.target.value)}
        onBlur={() => void commit()}
        className="w-28 rounded border border-transparent bg-transparent px-1 py-0.5 text-sm hover:border-gray-200 focus:border-gray-300 focus:bg-white focus:outline-none disabled:opacity-60"
      />
      {err && <p className="text-[11px] text-red-600">{err}</p>}
    </div>
  );
}

function OverridePopover({
  day,
  onClose,
  onPatch,
}: {
  day: SheetDayView;
  onClose: () => void;
  onPatch: (patch: SheetDayPatch) => Promise<void>;
}) {
  const [minutesText, setMinutesText] = useState(String(day.overtime.override ?? day.overtime.computed));
  const [reason, setReason] = useState(day.overtime.overrideReason ?? "");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const parsedMinutes = Number(minutesText);
  const validMinutes = minutesText.trim() !== "" && Number.isFinite(parsedMinutes) && parsedMinutes >= 0;
  const canSave = validMinutes && reason.trim().length > 0;

  async function save() {
    if (!canSave) return;
    setBusy(true);
    setErr(null);
    try {
      await onPatch({ overtimeMinutesOverride: Math.round(parsedMinutes), overrideReason: reason.trim() });
      onClose();
    } catch (error) {
      setErr(friendlyError(error, "覆寫失敗"));
    } finally {
      setBusy(false);
    }
  }

  async function clearOverride() {
    setBusy(true);
    setErr(null);
    try {
      await onPatch({ overtimeMinutesOverride: null });
      onClose();
    } catch (error) {
      setErr(friendlyError(error, "清除失敗"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="absolute left-0 top-full z-30 mt-1 w-60 rounded-lg border border-gray-200 bg-white p-3 text-left text-xs font-normal normal-case shadow-lg">
      <p className="mb-2 font-medium text-gray-700">覆寫加班時數</p>
      <p className="mb-2 text-gray-400">系統試算：{hours(day.overtime.computed)} 小時</p>
      <label className="mb-1 block text-gray-500">覆寫分鐘數</label>
      <input
        type="number"
        min={0}
        value={minutesText}
        onChange={(event) => setMinutesText(event.target.value)}
        className="mb-2 w-full rounded border border-gray-300 px-2 py-1"
      />
      <label className="mb-1 block text-gray-500">原因（必填）</label>
      <textarea
        value={reason}
        onChange={(event) => setReason(event.target.value)}
        rows={2}
        className="mb-2 w-full rounded border border-gray-300 px-2 py-1"
      />
      {err && <p className="mb-2 text-red-600">{err}</p>}
      <div className="flex items-center justify-between gap-2">
        <Button type="button" variant="secondary" size="sm" onClick={onClose}>取消</Button>
        <div className="flex gap-2">
          {day.overtime.override != null && (
            <Button type="button" variant="secondary" size="sm" onClick={() => void clearOverride()} disabled={busy}>清除覆寫</Button>
          )}
          <Button type="button" size="sm" onClick={() => void save()} disabled={busy || !canSave}>儲存</Button>
        </div>
      </div>
    </div>
  );
}

function AnomalyCell({
  day,
  noPunch,
  editable,
  onPatch,
}: {
  day: SheetDayView;
  noPunch: boolean;
  editable: boolean;
  onPatch: (patch: SheetDayPatch) => Promise<void>;
}) {
  const [ack, setAck] = useState(day.anomalyAck ?? "");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => setAck(day.anomalyAck ?? ""), [day.anomalyAck]);

  if (day.anomalies.length === 0 && !noPunch) return <span className="text-gray-300">—</span>;

  async function commit() {
    if (ack === (day.anomalyAck ?? "")) return;
    setBusy(true);
    setErr(null);
    try {
      await onPatch({ anomalyAck: ack });
    } catch (error) {
      setErr(friendlyError(error, "更新失敗"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-1">
      <div className="flex flex-wrap gap-1">
        {/* 「無打卡紀錄」只上畫面：列印不印標籤，那天沒有其他異常時照原本印「—」。 */}
        {noPunch && (
          <span title={NO_PUNCH_HINT} className={`no-print rounded-full px-2 py-0.5 text-[11px] font-medium ${SEVERITY_STYLE.warn}`}>
            {NO_PUNCH_LABEL}
          </span>
        )}
        {noPunch && day.anomalies.length === 0 && <span className="hidden text-gray-300 print:inline">—</span>}
        {day.anomalies.map((anomaly, i) => (
          <span
            key={`${anomaly.code}-${i}`}
            title={dayAnomalyText(anomaly)}
            className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${SEVERITY_STYLE[anomaly.severity] ?? SEVERITY_STYLE.info}`}
          >
            {dayAnomalyText(anomaly)}
          </span>
        ))}
      </div>
      {/* 說明欄只給真正的異常；「無打卡紀錄」是提示，不需要說明。 */}
      {editable && day.anomalies.length > 0 && (
        <div>
          <input
            value={ack}
            placeholder="填寫說明"
            disabled={busy}
            onChange={(event) => setAck(event.target.value)}
            onBlur={() => void commit()}
            className="w-32 rounded border border-gray-200 bg-white px-1.5 py-0.5 text-[11px] focus:border-gray-300 focus:outline-none disabled:opacity-60"
          />
          {err && <p className="text-[11px] text-red-600">{err}</p>}
        </div>
      )}
    </div>
  );
}

/**
 * 表頭／卡片的 ⓘ 計算說明：桌機滑鼠移過去看 title；手機點一下展開說明文字（再點收起）。
 * text 沒帶（員工端、舊 API）→ 不顯示。列印時隱藏。
 */
function ColumnNote({ text }: { text?: string }) {
  const [open, setOpen] = useState(false);
  if (!text) return null;
  return (
    <span className="no-print relative inline-block align-middle">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        title={text}
        aria-label="計算說明"
        aria-expanded={open}
        className="ml-1 inline-flex h-4 w-4 items-center justify-center rounded-full text-[11px] leading-none text-gray-400 hover:text-gray-700"
      >
        ⓘ
      </button>
      {open && (
        <span
          role="note"
          className="absolute left-0 top-5 z-20 block w-72 whitespace-normal rounded-md border border-gray-200 bg-white p-2 text-left text-[11px] font-normal leading-relaxed text-gray-700 shadow-lg"
        >
          {text}
        </span>
      )}
    </span>
  );
}

type ColumnNotes = Record<string, string> | null;

/**
 * 正職紙本下方薪資列（李瓊英紙本）：姓名/薪資/勞保/健保/請假/加班/津貼/實領，
 * 支出、薪資+支出與備註。津貼＝應發−本薪−加班費＋免稅津貼（與 Excel 小結同一口徑）。
 * 支出明細（日期/金額/內容(單價含稅)/專案名稱）＝下方 PaperExpenseTable（API 有帶 expenseItems 才畫）。
 */
function PaperSummary({ sheet, money: m }: { sheet: SheetView; money: SheetMoney }) {
  const base = m.salaryRaise ? m.salaryRaise.prevBase : m.base;
  const allowance =
    base == null ? undefined : Math.round((m.gross - base - m.otPay + (m.fixedAllowancesTaxFree ?? 0)) * 100) / 100;
  const cells: Array<[string, string]> = [
    ["姓名", sheet.employeeName],
    ["薪資", moneyIfAvailable(base)],
    ["勞保", money(m.laborInsurance)],
    ["健保", money(m.healthInsurance)],
    ["請假", m.leaveDeduction > 0 ? money(m.leaveDeduction) : "—"],
    ["加班", money(m.otPay)],
    ["津貼", moneyIfAvailable(allowance)],
    ["實領", money(m.net)],
  ];
  const taxId = sheet.companyTaxId?.trim();
  return (
    <div className="rounded-xl border border-gray-100 bg-white p-4 shadow-sm" aria-label="紙本薪資列">
      <div className="overflow-x-auto">
        <table className="w-full min-w-[640px] text-center text-sm">
          <thead>
            <tr className="bg-gray-50 text-xs font-medium text-gray-600">
              {cells.map(([label]) => (
                <th key={label} className="border border-gray-200 px-2 py-1.5">{label}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            <tr className="tabular-nums text-gray-900">
              {cells.map(([label, value]) => (
                <td key={label} className={`border border-gray-200 px-2 py-1.5 ${label === "實領" ? "font-bold text-red-600" : ""}`}>
                  {value}
                </td>
              ))}
            </tr>
          </tbody>
        </table>
      </div>
      <p className="mt-2 text-sm tabular-nums text-gray-700">
        支出：<span className="font-semibold text-red-600">{money(m.expenses)}</span>
        <span className="ml-6">薪資+支出：<span className="font-semibold text-red-600">{money(m.netPlusExpenses)}</span></span>
      </p>
      <p className="mt-1 text-xs text-gray-500">
        備註：加班半小時才算，每/天出勤補貼油資50{taxId ? `，發票請打公司統編NO.${taxId}` : "，發票請打公司統編"}。
      </p>
    </div>
  );
}

/**
 * 時薪／兼職紙本下方薪資列（張祐婷紙本）：姓名/薪資/勞保/健保/加班/請假/加給/實領——紙本沒有「獎金」欄，
 * 全勤獎金、給薪假工資併入「加給」並以附註說明；其他扣款（勞退自提、預支、遲到早退）也列附註，
 * 薪資＋加班＋加給−勞保−健保−請假−其他扣款＝實領。資料列在 lib/sheet-paper-summary.ts（有單元測試），
 * 與 Excel 出勤統計表（api hourly-attendance-statement）同一口徑。
 */
function HourlyPaperSummary({ sheet, money: m, layout }: { sheet: SheetView; money: SheetMoney; layout: SheetHourlyLayout }) {
  const s = hourlyPaperSummary(m);
  const values: string[] = [
    sheet.employeeName,
    moneyIfAvailable(s.base),
    money(s.laborInsurance),
    money(s.healthInsurance),
    money(s.overtime),
    s.leaveDeduction > 0 ? money(s.leaveDeduction) : "—",
    moneyIfAvailable(s.allowance),
    money(s.net),
  ];
  const expense = paperExpenseSummary(m, sheet.expenseItems);
  const taxId = sheet.companyTaxId?.trim();
  const remark = [layout.note, taxId ? `發票請打公司統編NO.${taxId}` : null].filter(Boolean).join("；");
  return (
    <div className="rounded-xl border border-gray-100 bg-white p-4 shadow-sm" aria-label="紙本薪資列">
      <div className="overflow-x-auto">
        <table className="w-full min-w-[640px] text-center text-sm">
          <thead>
            <tr className="bg-gray-50 text-xs font-medium text-gray-600">
              {HOURLY_PAPER_SUMMARY_COLUMNS.map((label) => (
                <th key={label} className="border border-gray-200 px-2 py-1.5">{label}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            <tr className="tabular-nums text-gray-900">
              {HOURLY_PAPER_SUMMARY_COLUMNS.map((label, i) => (
                <td key={label} className={`border border-gray-200 px-2 py-1.5 ${label === "實領" ? "font-bold text-red-600" : ""}`}>
                  {values[i]}
                </td>
              ))}
            </tr>
          </tbody>
        </table>
      </div>
      {s.notes.length > 0 && <p className="mt-2 text-xs text-red-600">{s.notes.join("；")}</p>}
      <p className="mt-2 text-sm tabular-nums text-gray-700">
        支出：<span className="font-semibold text-red-600">{money(expense.expenses)}</span>
        {expense.pending > 0 && <span className="ml-1 text-xs text-red-600">{`（含待核銷 ${money(expense.pending)}）`}</span>}
        <span className="ml-6">薪資+支出：<span className="font-semibold text-red-600">{money(expense.netPlusExpenses)}</span></span>
      </p>
      {remark && <p className="mt-1 text-xs text-gray-500">備註：{remark}</p>}
    </div>
  );
}

/**
 * 紙本支出明細：日期/金額/內容(單價含稅)/專案名稱＋小計（該月隨薪資給付的報銷；待核銷的在內容後標註）。
 * 後台月表（正職、時薪版都在紙本薪資列下方）與員工端月表共用。至少列 3 列（照紙本空白列）。
 */
export function PaperExpenseTable({ items }: { items: SheetExpenseItem[] }) {
  const { total } = paperExpenseTotals(items);
  const rows: Array<SheetExpenseItem | null> = [...items, ...Array.from({ length: Math.max(0, 3 - items.length) }, () => null)];
  const cell = "border border-gray-200 px-2 py-1.5";
  return (
    <div className="rounded-xl border border-gray-100 bg-white p-4 shadow-sm" aria-label="支出明細">
      <div className="overflow-x-auto">
        <table className="w-full min-w-[480px] text-sm">
          <thead>
            <tr className="bg-gray-50 text-center text-xs font-medium text-gray-600">
              {PAPER_EXPENSE_COLUMNS.map((label) => (
                <th key={label} className={cell}>{label}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((e, i) => (
              <tr key={i} className="text-gray-900">
                <td className={`${cell} text-center tabular-nums`}>{e ? paperExpenseDate(e.date) : "\u00a0"}</td>
                <td className={`${cell} text-center tabular-nums`}>{e ? money(e.amount) : ""}</td>
                <td className={`${cell} text-left`}>{e ? `${e.description}${e.pending ? "（待核銷）" : ""}` : ""}</td>
                <td className={`${cell} text-center`}>{e?.project ?? ""}</td>
              </tr>
            ))}
            <tr className="text-gray-900">
              <td className={`${cell} text-center`}>小計</td>
              <td className={`${cell} text-center font-semibold tabular-nums`}>{money(total)}</td>
              <td className={cell} />
              <td className={cell} />
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  );
}

function SummaryRow({
  totals,
  tierLabels,
  outingMinutes,
  notes,
}: {
  totals: SheetTotals;
  tierLabels: [string, string, string];
  outingMinutes: number;
  notes?: ColumnNotes;
}) {
  const leaveTypeEntries = Object.entries(totals.leaveByType).filter(([, minutes]) => minutes > 0);
  const beyondCap = totals.overtimeBeyondCapMinutes ?? 0;
  return (
    <div className="grid grid-cols-2 gap-3 md:grid-cols-8">
      <div className="rounded-xl bg-slate-50 p-4">
        <p className="text-xs text-slate-500">出勤天數<ColumnNote text={notes?.attendanceDays} /></p>
        <p className="mt-1 text-xl font-semibold text-slate-900">{totals.attendanceDays} 天</p>
      </div>
      <div className="rounded-xl bg-slate-50 p-4">
        <p className="text-xs text-slate-500">出勤工時<ColumnNote text={notes ? `${notes.workedTotal ?? ""}${notes.workedHours ? `\n${notes.workedHours}` : ""}` : undefined} /></p>
        <p className="mt-1 text-xl font-semibold text-slate-900">{hours(totals.workedMinutes)} 小時</p>
      </div>
      <div className="rounded-xl bg-slate-50 p-4">
        <p className="text-xs text-slate-500">外出時數<ColumnNote text={notes?.outingTotal} /></p>
        <p className="mt-1 text-xl font-semibold text-slate-900">{hours(outingMinutes)} 小時</p>
      </div>
      <div className="rounded-xl bg-red-50 p-4">
        <p className="text-xs text-red-600">遲到<ColumnNote text={notes ? `${notes.lateTotal ?? ""}${notes.late ? `\n${notes.late}` : ""}` : undefined} /></p>
        <p className="mt-1 text-xl font-semibold text-red-700">{longMinutes(totals.lateMinutes)}</p>
      </div>
      <div className="rounded-xl bg-purple-50 p-4">
        <p className="text-xs text-purple-600">請假合計<ColumnNote text={notes?.leaveTotal} /></p>
        <p className="mt-1 text-xl font-semibold text-purple-700">{formatLeaveDurationMinutes(totals.leaveMinutes)}</p>
        {leaveTypeEntries.length > 0 && (
          <p className="mt-1 flex flex-wrap gap-1 text-[11px] text-purple-500">
            {leaveTypeEntries.map(([type, minutes]) => (
              <span key={type} className="rounded-full bg-purple-100 px-1.5 py-0.5">
                {type} {formatLeaveDurationMinutes(minutes)}
              </span>
            ))}
          </p>
        )}
      </div>
      <div className="rounded-xl bg-blue-50 p-4">
        <p className="text-xs text-blue-600">
          加班（{tierLabels[0]}／{tierLabels[1]}／{tierLabels[2]}）與總計
          <ColumnNote text={notes?.otTotal} />
        </p>
        <p className="mt-1 text-xl font-semibold text-blue-700">
          {hours(totals.otTier1)} / {hours(totals.otTier2)} / {hours(totals.otTier3)}
        </p>
        <p className="mt-1 text-xs text-blue-500">總計 {hours(totals.otTotal)} 小時</p>
      </div>
      <div className={`rounded-xl p-4 ${beyondCap > 0 ? "bg-orange-50" : "bg-gray-50"}`}>
        <p className={`text-xs ${beyondCap > 0 ? "text-orange-600" : "text-gray-500"}`}>超額（另行給付）<ColumnNote text={notes?.beyondCapTotal} /></p>
        <p className={`mt-1 text-xl font-semibold ${beyondCap > 0 ? "text-orange-700" : "text-gray-400"}`}>
          {hours(beyondCap)} 小時
        </p>
        {beyondCap > 0 && <p className="mt-1 text-[11px] text-orange-500">超過月上限，不計加班費</p>}
      </div>
      <div className={`rounded-xl p-4 ${alertStyle(totals.overtimeMonthlyAlert)}`}>
        <p className="text-xs opacity-80">月累計加班提醒<ColumnNote text={notes?.monthlyAlert} /></p>
        <p className="mt-1 text-xl font-semibold">{alertLabel(totals.overtimeMonthlyAlert)}</p>
      </div>
    </div>
  );
}

function MoneyCard({ money: m, tierLabels, notes }: { money: SheetMoney; tierLabels: [string, string, string]; notes?: ColumnNotes }) {
  // 加班費三格的 ⓘ：列名與 sheetMoneySections 同一份（`加班費 ${tierLabels[i]}`）。
  const rowNotes: Record<string, string | undefined> = {
    [`加班費 ${tierLabels[0]}`]: notes?.otPayTier1,
    [`加班費 ${tierLabels[1]}`]: notes?.otPayTier2,
    [`加班費 ${tierLabels[2]}`]: notes?.otPayTier3,
  };
  // 三段資料列（含 2026-11-08 的「免稅津貼（不計應發）」）在 lib/attendance-sheet-money.ts，有單元測試。
  const sections = sheetMoneySections(m, tierLabels);
  return (
    <div className="rounded-xl border border-gray-100 bg-white p-4 shadow-sm">
      <p className="mb-3 text-sm font-semibold text-gray-700">薪資試算</p>
      <p className="mb-3 text-xs text-gray-500">
        基準時薪 {hourlyRateText(m.hourlyWage)}
        <ColumnNote text={notes?.hourlyWage} />
        {m.hourlyRegularMinutes !== undefined && <>　計薪正常工時 {hours(m.hourlyRegularMinutes)} 小時</>}
        {m.overtimeHourlyBase !== undefined && (
          <>
            　加班時薪基數 {hourlyRateText(m.overtimeHourlyBase)}
            {overtimeBaseNote(m)}
            <ColumnNote text={notes?.overtimeHourlyBase} />
          </>
        )}
      </p>
      <div className="grid gap-4 text-sm md:grid-cols-3">
        {sections.map((section) => (
          <section key={section.title} aria-label={section.title}>
            <h3 className="mb-2 border-b border-gray-200 pb-1 text-xs font-semibold text-gray-600">{section.title}</h3>
            <div className="space-y-2">
              {section.rows.map(([label, value]) => {
                const strong = SHEET_MONEY_STRONG.includes(label);
                return <MoneyRow key={label} label={label} value={moneyIfAvailable(value)} strong={strong} note={rowNotes[label]} />;
              })}
            </div>
          </section>
        ))}
      </div>
    </div>
  );
}

function MoneyRow({
  label,
  value,
  strong,
  note,
}: {
  label: string;
  value: string;
  strong?: boolean;
  note?: string;
}) {
  return (
    <div>
      <p className="text-xs text-gray-400">
        {label}
        <ColumnNote text={note} />
      </p>
      <p className={`mt-0.5 tabular-nums ${strong ? "font-semibold text-gray-900" : "text-gray-700"}`}>
        {value}
      </p>
    </div>
  );
}

/** 規則造成的說明（未核准未計入、假日扣休息；2026-12-24），沒有就不畫。 */
function DayRuleNotes({ day }: { day: SheetDayView }) {
  return (
    <>
      {sheetDayRuleNotes(day).map((text) => (
        <div key={text} className="mt-0.5 text-[11px] text-gray-500">
          {text}
        </div>
      ))}
    </>
  );
}
