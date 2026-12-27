"use client";

import { projectOptionsOf } from "@/lib/entity-options";
import { SearchableSelect } from "@/components/SearchableSelect";
import { Fragment, useEffect, useMemo, useState } from "react";
import { StickyTableScroll } from "@/components/StickyTableScroll";
import { DinnerToggle, InlineTextCell, PaperExpenseTable } from "@/components/AttendanceSheetTable";
import { partitionSheetDays } from "@/lib/attendance-day-filter";
import type { SheetDayPatch, SheetDayView, SheetView } from "@/lib/attendance-sheets-api";
import { getMyWorklogProjects } from "@/lib/ess-api";
import { essExcelRow } from "@/lib/ess-excel-sheet";
import { sheetDayRuleNotes } from "@/lib/sheet-day-notes";
import type { WorklogProject } from "@/lib/worklog";

/** Excel「出勤統計表」A:I 表頭（照業主 Excel；三個時數欄名照規則 hourlyLayout.labels）。 */
export function essExcelHeaders(sheet: Pick<SheetView, "hourlyLayout">): string[] {
  const labels = sheet.hourlyLayout?.labels ?? ["1-8", "9-10", "11-12"];
  return ["日期", "星期", "起", "迄", labels[0], labels[1], labels[2] === "—" ? "" : labels[2], "金額", "備註"];
}

/**
 * 員工端 App 表格（2026-12-11 業主）：只顯示公司 Excel 出勤統計表的欄位（A:I）。
 * 可編輯（草稿／退回）時，點日期展開那天的編輯區（2026-12-11 驗收 S3：內容、外出地點、專案、晚餐、備註、異常說明）；
 * 異常標籤、超額、ⓘ、月加班警示只在後台。tz＝租戶時區（起／迄的時鐘）。
 */
export function EssExcelSheetTable({
  sheet,
  editable,
  onPatchDay,
  tz,
  sparse = false,
}: {
  sheet: SheetView;
  editable: boolean;
  onPatchDay?: (date: string, patch: SheetDayPatch) => void | Promise<void>;
  tz?: string;
  /** 時薪／兼職人員：預設只顯示有紀錄的日子（GET /me sparseDays）。 */
  sparse?: boolean;
}) {
  const [showAll, setShowAll] = useState(false);
  const [openDate, setOpenDate] = useState<string | null>(null);
  const [projects, setProjects] = useState<WorklogProject[] | null>(null);
  useEffect(() => {
    if (!editable) return;
    let alive = true;
    getMyWorklogProjects()
      .then((r) => alive && setProjects(r.projects))
      .catch(() => alive && setProjects([]));
    return () => {
      alive = false;
    };
  }, [editable]);
  const partition = useMemo(() => partitionSheetDays(sheet.days, showAll, undefined, sparse || sheet.sparseDays === true), [sheet.days, sheet.sparseDays, showAll, sparse]);
  const headers = essExcelHeaders(sheet);
  const patch = async (date: string, value: SheetDayPatch) => {
    if (onPatchDay) await onPatchDay(date, value);
  };
  const th = "px-2 py-2 font-medium";
  return (
    <div className="print-sheet space-y-3">
      {partition.total > 0 && (
        <label className="no-print inline-flex min-h-11 cursor-pointer items-center gap-2 text-sm text-gray-700 sm:min-h-9">
          <input
            type="checkbox"
            role="switch"
            checked={showAll}
            onChange={(e) => setShowAll(e.target.checked)}
            className="h-5 w-5 cursor-pointer rounded accent-[var(--brand)]"
          />
          <span className="font-medium">顯示全月</span>
        </label>
      )}
      <StickyTableScroll className="rounded-lg border border-gray-200 bg-white">
        <table className="w-full min-w-[640px] text-left text-[13px] leading-[1.4] text-gray-900" aria-label="出勤統計表">
          <thead>
            <tr className="border-b border-gray-200 bg-gray-50 text-xs text-gray-600">
              {headers.map((h, i) => (
                <th key={i} className={`${th} ${i >= 4 && i <= 7 ? "text-right" : ""}`}>
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {partition.entries
              .filter((e) => !e.hidden)
              .map(({ item: day }) => {
                const r = essExcelRow(day, sheet.hourlyLayout ?? null, tz, sheet.money ?? null);
                const open = editable && openDate === day.date;
                return (
                  <Fragment key={day.date}>
                    <tr className="border-b border-gray-100 align-top">
                      <td className="px-2 py-2 whitespace-nowrap">
                        {editable ? (
                          <button
                            type="button"
                            className="underline decoration-dotted underline-offset-2"
                            aria-expanded={open}
                            aria-label={`${r.dateLabel} 填寫內容`}
                            onClick={() => setOpenDate(open ? null : day.date)}
                          >
                            {r.dateLabel}
                          </button>
                        ) : (
                          r.dateLabel
                        )}
                      </td>
                      <td className="px-2 py-2 whitespace-nowrap">{r.weekday}</td>
                      <td className="px-2 py-2 tabular-nums">{r.start}</td>
                      <td className="px-2 py-2 tabular-nums">{r.end}</td>
                      <td className="px-2 py-2 text-right tabular-nums">{r.regular}</td>
                      <td className="px-2 py-2 text-right tabular-nums">{r.tier1}</td>
                      <td className="px-2 py-2 text-right tabular-nums">{r.tier2}</td>
                      <td className="px-2 py-2 text-right tabular-nums">{r.amount}</td>
                      <td className="px-2 py-2">
                        <span className="text-xs">{[r.remark, ...sheetDayRuleNotes(day)].filter(Boolean).join("；")}</span>
                      </td>
                    </tr>
                    {open && (
                      <tr className="no-print border-b border-gray-100 bg-gray-50">
                        <td colSpan={9} className="px-3 py-3">
                          <EssDayEditor day={day} projects={projects} dinnerEditable={sheet.status !== "approved" && sheet.status !== "locked"} onPatch={(v) => patch(day.date, v)} />
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            {partition.total === 0 && (
              <tr>
                <td colSpan={9} className="py-6 text-center text-gray-400">
                  本期尚無資料
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </StickyTableScroll>
      {/* 紙本下方支出明細（日期/金額/內容(單價含稅)/專案名稱）：本人自己的報銷；薪資列不在員工端顯示（薪資由薪資單呈現）。 */}
      {sheet.expenseItems && <PaperExpenseTable items={sheet.expenseItems} />}
    </div>
  );
}

/** 某天的編輯區（員工端；顯示維持 A:I，點日期才展開）。 */
function EssDayEditor({
  day,
  projects,
  dinnerEditable,
  onPatch,
}: {
  day: SheetDayView;
  projects: WorklogProject[] | null;
  dinnerEditable: boolean;
  onPatch: (patch: SheetDayPatch) => Promise<void>;
}) {
  const needsAck = day.anomalies.some((a) => a.severity === "error");
  const label = "w-20 shrink-0 text-xs text-gray-600";
  return (
    <div className="grid gap-2 text-sm sm:grid-cols-2">
      <div className="flex items-start gap-2">
        <span className={label}>內容</span>
        <InlineTextCell value={day.content} editable placeholder="內容" onSave={(v) => onPatch({ content: v })} />
      </div>
      <div className="flex items-start gap-2">
        <span className={label}>外出地點</span>
        <InlineTextCell value={day.outingNote} editable placeholder="外出地點" onSave={(v) => onPatch({ outingNote: v })} />
      </div>
      <label className="flex items-center gap-2">
        <span className={label}>專案</span>
        <span className="min-w-0 flex-1">
          <SearchableSelect
            options={[
              ...(day.projectId && !(projects ?? []).some((p) => p.id === day.projectId)
                ? [{ id: day.projectId, label: day.projectName ?? "目前專案" }]
                : []),
              ...projectOptionsOf(projects ?? []),
            ]}
            value={day.projectId ?? ""}
            onChange={(id) => void onPatch({ projectId: id || null })}
            placeholder="輸入專案編號／名稱搜尋"
            emptyLabel="（無）"
            ariaLabel={`${day.date} 專案`}
            inputClassName="min-h-9 w-full rounded border border-gray-300 bg-white px-2 text-sm"
          />
        </span>
      </label>
      <div className="flex items-center gap-2">
        <span className={label}>晚餐</span>
        <DinnerToggle day={day} editable={dinnerEditable} onPatch={onPatch} />
        {!day.dinner?.optIn && <span className="text-xs text-gray-400">（公司規則不需勾選）</span>}
      </div>
      <div className="flex items-start gap-2">
        <span className={label}>備註</span>
        <InlineTextCell value={day.note} editable placeholder="備註" onSave={(v) => onPatch({ note: v })} />
      </div>
      {needsAck && (
        <div className="flex items-start gap-2">
          <span className={label}>待確認說明</span>
          <InlineTextCell value={day.anomalyAck} editable placeholder="請填說明" onSave={(v) => onPatch({ anomalyAck: v })} />
        </div>
      )}
    </div>
  );
}
