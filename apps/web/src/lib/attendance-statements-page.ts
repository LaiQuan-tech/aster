/**
 * 後台「出勤統計表」合併頁（2026-11-09 業主：原「出勤月表與月結」/admin/attendance-sheets 併進來，
 * 一頁完成「看＋簽核＋結算進度」）的純邏輯：網址 query 讀寫、員工清單（員工主檔 × 當月月表）組裝與篩選、
 * 狀態磚計數。不 import React／DOM，單元測試在 __tests__/attendance-statements-page.test.ts。
 *
 * 網址：/admin/attendance-statements?employee=<id>&period=YYYY-MM&status=<SheetStatus>&dept=<deptId>&anomaly=1
 *   - 舊網址 /admin/attendance-sheets（帶的 query 原樣保留）與 /admin/attendance-sheets/:id（→ ?sheet=:id，
 *     頁面用 GET /attendance-sheets/:id 換成 employee＋period 後從網址拿掉）都轉址到這裡（admin-nav ADMIN_REDIRECTS）。
 *   - `deptId` 也收（舊列表頁 API 參數名），寫回時一律用 `dept`。
 */
import type { Employee } from "./admin-api";
import { filterEmployeeOptions, type EmployeeOption } from "./employee-combobox";
import type { SheetListItem, SheetStatus } from "./attendance-sheets-api";

export const STATEMENT_STATUS_TILES: readonly SheetStatus[] = [
  "draft",
  "submitted",
  "manager_reviewed",
  "approved",
  "locked",
  "returned",
];

const PERIOD_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

export interface StatementsQuery {
  employee: string | null;
  period: string | null;
  status: SheetStatus | "";
  dept: string;
  anomaly: boolean;
  /** 舊網址 /admin/attendance-sheets/:id 轉來的月表 id（只讀不寫）。 */
  sheet: string | null;
}

export function readStatementsQuery(search: string): StatementsQuery {
  const qs = new URLSearchParams(search);
  const period = qs.get("period");
  const status = qs.get("status") ?? "";
  const anomaly = qs.get("anomaly");
  return {
    employee: qs.get("employee") || null,
    period: period && PERIOD_RE.test(period) ? period : null,
    status: (STATEMENT_STATUS_TILES as readonly string[]).includes(status) ? (status as SheetStatus) : "",
    dept: qs.get("dept") || qs.get("deptId") || "",
    anomaly: anomaly === "1" || anomaly === "true",
    sheet: qs.get("sheet") || null,
  };
}

/** 狀態 → 網址 search（含開頭的「?」；全空回 ""）。不寫 sheet（換成 employee＋period 後就丟掉）。 */
export function buildStatementsSearch(q: Omit<StatementsQuery, "sheet">): string {
  const qs = new URLSearchParams();
  if (q.employee) qs.set("employee", q.employee);
  if (q.period) qs.set("period", q.period);
  if (q.status) qs.set("status", q.status);
  if (q.dept) qs.set("dept", q.dept);
  if (q.anomaly) qs.set("anomaly", "1");
  const s = qs.toString();
  return s ? `?${s}` : "";
}

export interface RosterRow {
  employeeId: string;
  empNo: string | null;
  name: string;
  active: boolean;
  deptId: string | null;
  /** 當月月表（沒有＝尚未產生或不在職）。 */
  sheet: SheetListItem | null;
}

/**
 * 員工主檔 × 當月月表 → 左側清單。在職員工全列；離職員工只有當月有月表才列（例如月中離職）。
 * 月表的員工若不在主檔清單（例如主檔讀取失敗）也照列，資料以月表為準。
 * 排序：在職在前 → 工號 → 姓名。
 */
export function buildRoster(employees: readonly Employee[], sheets: readonly SheetListItem[]): RosterRow[] {
  const sheetByEmp = new Map<string, SheetListItem>();
  for (const s of sheets) sheetByEmp.set(s.employeeId, s);
  const rows: RosterRow[] = [];
  const seen = new Set<string>();
  for (const e of employees) {
    const sheet = sheetByEmp.get(e.id) ?? null;
    const active = e.status === "active";
    if (!active && !sheet) continue;
    seen.add(e.id);
    rows.push({ employeeId: e.id, empNo: e.emp_no, name: e.name, active, deptId: e.dept_id, sheet });
  }
  for (const s of sheets) {
    if (seen.has(s.employeeId)) continue;
    rows.push({ employeeId: s.employeeId, empNo: s.employeeNo, name: s.employeeName, active: true, deptId: s.deptId, sheet: s });
  }
  return rows.sort(
    (a, b) =>
      Number(!a.active) - Number(!b.active) ||
      String(a.empNo ?? "").localeCompare(String(b.empNo ?? "")) ||
      a.name.localeCompare(b.name),
  );
}

export function hasAnomaly(sheet: SheetListItem | null): boolean {
  return !!sheet && sheet.anomalyCount.error + sheet.anomalyCount.warn > 0;
}

/** 清單列 → 搜尋用的選項（沿用 EmployeeCombobox 的篩選邏輯：工號／姓名、多字皆須命中）。 */
export function rosterOption(row: RosterRow): EmployeeOption {
  return {
    id: row.employeeId,
    label: row.empNo ? `${row.empNo} · ${row.name}` : row.name,
    searchText: row.empNo ?? "",
    note: row.active ? undefined : "已離職",
  };
}

/**
 * 篩選：部門（以月表的 deptId 為準、無月表才用員工主檔的 dept_id；與狀態磚同口徑）、狀態（只留該狀態的月表）、只看異常
 * （error＋warn > 0，與 API anomaly=1 同一條件）、關鍵字。
 */
/**
 * 這一列還需不需要管理員處理（預設清單只看這些，已核准／已鎖定的乾淨月表不佔版面）：
 * 無月表、未送出（草稿／退回）、待主管審、待核准，或未完成且有需處理異常。
 */
export function isTodoRow(row: RosterRow): boolean {
  const s = row.sheet;
  if (!s) return row.active;
  if (s.status === "approved" || s.status === "locked") return false;
  return true;
}

/** 待辦排序：需處理異常在前 → 待核准 → 待主管審 → 未送出／無月表；同級維持原順序。 */
function todoRank(row: RosterRow): number {
  const s = row.sheet;
  if (s && s.anomalyCount.error > 0 && s.status !== "approved" && s.status !== "locked") return 0;
  if (s?.status === "manager_reviewed") return 1;
  if (s?.status === "submitted") return 2;
  return 3;
}

export function filterRoster(
  rows: readonly RosterRow[],
  f: { status: SheetStatus | ""; dept: string; anomaly: boolean; query: string; todoOnly?: boolean },
): RosterRow[] {
  let out = rows.filter((r) => {
    if (f.dept && (r.sheet?.deptId ?? r.deptId ?? null) !== f.dept) return false;
    if (f.status && r.sheet?.status !== f.status) return false;
    if (f.anomaly && !hasAnomaly(r.sheet)) return false;
    if (f.todoOnly && !isTodoRow(r)) return false;
    return true;
  });
  if (f.todoOnly) out = [...out].sort((a, b) => todoRank(a) - todoRank(b));
  if (f.query.trim()) {
    const keep = new Set(filterEmployeeOptions(out.map(rosterOption), f.query).map((o) => o.id));
    out = out.filter((r) => keep.has(r.employeeId));
  }
  return out;
}

export interface StatusStats {
  total: number;
  byStatus: Record<SheetStatus, number>;
  hasError: number;
  /** 有任何異常（error 或 warn）的張數，與「只看異常」同一條件（hasAnomaly）。 */
  anyAnomaly: number;
}

/** 狀態磚：計數不受狀態篩選影響（點磚＝切篩選），只吃部門篩選後的月表。 */
export function statusStats(sheets: readonly SheetListItem[], dept: string): StatusStats {
  const byStatus = Object.fromEntries(STATEMENT_STATUS_TILES.map((s) => [s, 0])) as Record<SheetStatus, number>;
  let total = 0;
  let hasError = 0;
  let anyAnomaly = 0;
  for (const s of sheets) {
    if (dept && s.deptId !== dept) continue;
    total += 1;
    byStatus[s.status] = (byStatus[s.status] ?? 0) + 1;
    if (s.anomalyCount.error > 0) hasError += 1;
    if (hasAnomaly(s)) anyAnomaly += 1;
  }
  return { total, byStatus, hasError, anyAnomaly };
}

export interface TodoSummary {
  /** 篩選範圍內的人數（部門篩選後）。 */
  people: number;
  /** 還沒產生月表（在職）。 */
  noSheet: number;
  /** 草稿＋退回：員工還沒（再）送出。 */
  notSubmitted: number;
  /** 已送出、等主管審。 */
  waitingManager: number;
  /** 主管已審、等核准。 */
  waitingApprove: number;
  /** 待核准且完全無異常（error＋warn 皆 0）：可一鍵批次核准的月表 id。 */
  cleanReadyIds: string[];
  /** 未完成且有需處理異常（error > 0）的人數，要逐筆看。 */
  anomalyPeople: number;
  /** 已核准＋已鎖定。 */
  done: number;
  /** 還需處理的人數（isTodoRow）。 */
  todo: number;
  /**
   * 下一步（頁面只給一顆主要按鈕）：generate 產生月表／batch 一鍵核准無異常／
   * anomaly 逐筆看異常／manager 到審核中心等主管審／chase 看未送出／payroll 去月結發薪鎖定。
   */
  nextStep: "generate" | "batch" | "anomaly" | "manager" | "chase" | "payroll";
}

/** 「需要處理什麼」總覽：吃部門篩選後的員工清單（與清單同一口徑）。 */
export function todoSummary(rows: readonly RosterRow[], dept: string): TodoSummary {
  const scoped = dept ? rows.filter((r) => (r.sheet?.deptId ?? r.deptId ?? null) === dept) : rows;
  const out: TodoSummary = {
    people: scoped.length,
    noSheet: 0,
    notSubmitted: 0,
    waitingManager: 0,
    waitingApprove: 0,
    cleanReadyIds: [],
    anomalyPeople: 0,
    done: 0,
    todo: 0,
    nextStep: "payroll",
  };
  for (const r of scoped) {
    if (isTodoRow(r)) out.todo += 1;
    const s = r.sheet;
    if (!s) {
      if (r.active) out.noSheet += 1;
      continue;
    }
    if (s.status === "draft" || s.status === "returned") out.notSubmitted += 1;
    else if (s.status === "submitted") out.waitingManager += 1;
    else if (s.status === "manager_reviewed") {
      out.waitingApprove += 1;
      if (s.anomalyCount.error + s.anomalyCount.warn === 0) out.cleanReadyIds.push(s.id);
    } else out.done += 1;
    if (s.anomalyCount.error > 0 && s.status !== "approved" && s.status !== "locked") out.anomalyPeople += 1;
  }
  out.nextStep =
    out.people > 0 && out.noSheet === out.people
      ? "generate"
      : out.cleanReadyIds.length > 0
        ? "batch"
        : out.anomalyPeople > 0 || out.waitingApprove > 0
          ? "anomaly"
          : out.waitingManager > 0
            ? "manager"
            : out.notSubmitted + out.noSheet > 0
              ? "chase"
              : "payroll";
  return out;
}

/** 依月表狀態可用的簽核動作（與原 /admin/attendance-sheets/[id] 相同；後端仍會再擋）。 */
export function sheetActions(status: SheetStatus): { submit: boolean; review: boolean; approve: boolean; return: boolean; reopen: boolean; recompute: boolean } {
  return {
    /** 代員工送出、代主管審核（2026-12-27）：API 本來就允許 HR／會計，這裡只決定按鈕出不出現。 */
    submit: status === "draft" || status === "returned",
    review: status === "submitted",
    approve: status === "manager_reviewed",
    return: status === "submitted" || status === "manager_reviewed" || status === "approved",
    reopen: status === "approved",
    recompute: status === "draft" || status === "returned",
  };
}

/**
 * 出勤月表狀態標籤的說明（2026-12-28 業主：「各狀態的說明要寫上去，滑鼠移過去要顯示」）：
 * 意思＋下一步，給員工清單的 title 用。none＝這個月沒有月表。
 */
export const SHEET_STATUS_HELP: Record<SheetStatus | "none", { meaning: string; next: string }> = {
  none: { meaning: "這個月還沒有產生這位的出勤月表（或不在職）。", next: "在上方「更多」按「產生月表」。" },
  draft: { meaning: "月表已產生，員工還沒送出。", next: "等員工送出，或在「更多」批次代送。" },
  returned: { meaning: "月表被退回，等員工修改後重新送出。", next: "等員工重送，或在「更多」批次代送。" },
  submitted: { meaning: "員工已送出，等主管審核。", next: "等主管審，或到審核中心處理。" },
  manager_reviewed: { meaning: "主管已審，等人資／會計核准。", next: "沒有待確認項目的可一鍵核准；有的先填說明。" },
  approved: { meaning: "出勤月表已核准，可以拿來算薪資。", next: "往下執行薪資、定案、發放。" },
  locked: { meaning: "這個月已完成發薪並鎖定，月表不能再改。", next: "不用再處理；要改須由老闆（或老闆指定的人）重新開放。" },
};

export function sheetStatusTitle(status: SheetStatus | "none", label: string): string {
  const h = SHEET_STATUS_HELP[status];
  return `出勤月表・${label}：${h.meaning}\n下一步：${h.next}`;
}

/** 加班累計警示的字色（值＝已達的門檻小時數，門檻來自規則，預設 36／40／46）。 */
export function otAlertClass(alert: SheetListItem["overtimeMonthlyAlert"]): string {
  if (alert === "none") return "text-gray-500";
  const hours = Number(alert);
  if (hours >= 46) return "text-red-700 font-semibold";
  if (hours >= 40) return "text-orange-600 font-semibold";
  if (hours > 0) return "text-amber-600 font-semibold";
  return "text-gray-500";
}
