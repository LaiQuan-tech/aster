"use client";

import { SHEET_STATUS_LABEL } from "@/lib/attendance-sheets-api";
import { otAlertClass, sheetStatusTitle, type RosterRow } from "@/lib/attendance-statements-page";
import type { PayStatusKey } from "@/lib/payroll-month-api";
import { PayStatusTag } from "../../payroll/_components/PayStatusTag";
import { anomalyPills, type SheetFocus } from "@/lib/sheet-focus";

/**
 * 出勤統計表合併頁左側的員工清單（2026-11-09；取代原「出勤月表」列表頁的每員工一列）：
 * 2026-12-28：每人多一個「薪資」狀態標籤（未產生／草稿／已定案／已鎖定…）；月表與薪資標籤滑鼠移上去都顯示意思與下一步。
 * 工號姓名、月表狀態、異常數（需處理紅／提醒黃）、加班累計與 36／40／46 小時警示、送出／核准時間；點選＝右側顯示該員工。
 */

function fmtShort(iso: string | null): string {
  if (!iso) return "—";
  return new Date(iso).toLocaleString("zh-TW", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
}

export function EmployeeRoster({
  rows,
  selectedId,
  onSelect,
  deptName,
  payStatusById,
}: {
  /** 每人這個月的薪資狀態（草稿／已定案／已鎖定…）；沒給（非人資、還沒載入）就只顯示月表狀態。 */
  payStatusById?: ReadonlyMap<string, PayStatusKey> | null;
  rows: readonly RosterRow[];
  selectedId: string;
  /** focus：點的是「需處理／提醒」藥丸（直接到該員工的異常清單）。 */
  onSelect: (employeeId: string, focus?: SheetFocus) => void;
  deptName: (deptId: string | null) => string | null;
}) {
  if (rows.length === 0) return <p className="px-3 py-6 text-center text-sm text-gray-500">沒有符合條件的員工</p>;
  return (
    <ul className="divide-y divide-gray-100" aria-label="員工清單">
      {rows.map((row) => {
        const s = row.sheet;
        const selected = row.employeeId === selectedId;
        const dept = deptName(row.deptId ?? s?.deptId ?? null) ?? s?.department ?? null;
        const pay = payStatusById?.get(row.employeeId) ?? null;
        return (
          <li key={row.employeeId}>
            <button
              type="button"
              onClick={() => onSelect(row.employeeId)}
              aria-current={selected ? "true" : undefined}
              className={`block w-full px-3 py-1.5 text-left ${selected ? "bg-gray-100" : "hover:bg-gray-50"}`}
              style={selected ? { boxShadow: "inset 3px 0 0 var(--brand)" } : undefined}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="min-w-0 truncate text-sm font-medium text-gray-900">
                  {row.empNo ? `${row.empNo} · ${row.name}` : row.name}
                  {!row.active && <span className="ml-1 text-xs font-normal text-gray-400">已離職</span>}
                </span>
                <span
                  title={sheetStatusTitle(s ? s.status : "none", s ? SHEET_STATUS_LABEL[s.status] : "無月表")}
                  className={`shrink-0 cursor-help rounded-full px-2 py-0.5 text-[11px] ${s ? "bg-gray-100 text-gray-700" : "bg-white text-gray-400 ring-1 ring-gray-200"}`}
                >
                  {s ? SHEET_STATUS_LABEL[s.status] : "無月表"}
                </span>
              </div>
              {pay && (
                <div className="mt-1 flex items-center gap-1.5 text-[11px]" data-testid={`roster-pay-status-${row.employeeId}`}>
                  <span className="text-gray-400">薪資</span>
                  <PayStatusTag status={pay} size="sm" />
                </div>
              )}
              {s && (
                <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px]">
                  {dept && <span className="text-gray-400">{dept}</span>}
                  <span className={`tabular-nums ${otAlertClass(s.overtimeMonthlyAlert)}`}>
                    加班 {(s.otTotalMinutes / 60).toFixed(1)}h{s.overtimeMonthlyAlert !== "none" && ` (${s.overtimeMonthlyAlert})`}
                  </span>
                  {(s.submittedAt || s.approvedAt) && (
                    <span className="text-gray-400" title={`送出 ${fmtShort(s.submittedAt)}・核准 ${fmtShort(s.approvedAt)}`}>
                      {fmtShort(s.approvedAt ?? s.submittedAt)}
                    </span>
                  )}
                </div>
              )}
            </button>
            {s && (s.anomalyCount.error > 0 || s.anomalyCount.warn > 0) && (
              // 藥丸是獨立按鈕（不能包在列按鈕裡）：點了換到這位員工並展開、篩選異常清單。
              <div
                className={`flex flex-wrap gap-1.5 px-3 pb-1.5 text-[11px] ${selected ? "bg-gray-100" : ""}`}
                style={selected ? { boxShadow: "inset 3px 0 0 var(--brand)" } : undefined}
              >
                {anomalyPills(s.anomalyCount).map((p) => (
                  <button
                    key={p.focus}
                    type="button"
                    onClick={() => onSelect(row.employeeId, p.focus)}
                    aria-label={`${row.name}：${p.ariaLabel}`}
                    className={`cursor-pointer rounded-full px-1.5 underline-offset-2 hover:underline focus:outline-none focus-visible:ring-2 ${
                      p.focus === "anomalies-error"
                        ? "bg-amber-100 text-amber-900 hover:bg-amber-200 focus-visible:ring-amber-400"
                        : "bg-amber-100 text-amber-700 hover:bg-amber-200 focus-visible:ring-amber-400"
                    }`}
                  >
                    {p.label} ›
                  </button>
                ))}
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
}
