import { describe, expect, it } from "vitest";
import type { Employee } from "../admin-api";
import type { SheetListItem } from "../attendance-sheets-api";
import {
  buildRoster,
  buildStatementsSearch,
  filterRoster,
  readStatementsQuery,
  sheetActions,
  SHEET_STATUS_HELP,
  sheetStatusTitle,
  STATEMENT_STATUS_TILES,
  hasAnomaly,
  statusStats,
  todoSummary,
} from "../attendance-statements-page";

function emp(id: string, empNo: string, name: string, extra: Partial<Employee> = {}): Employee {
  return {
    id,
    tenant_id: "t",
    user_id: `u-${id}`,
    name,
    role: "employee",
    dept_id: "d1",
    emp_no: empNo,
    employment_type: null,
    hire_date: null,
    terminated_at: null,
    status: "active",
    created_at: "2026-01-01",
    email: null,
    ...extra,
  };
}

function sheet(employeeId: string, extra: Partial<SheetListItem> = {}): SheetListItem {
  return {
    id: `s-${employeeId}`,
    employeeId,
    employeeName: `N-${employeeId}`,
    employeeNo: null,
    department: "業務部",
    deptId: "d1",
    period: "2026-10",
    status: "draft",
    managerEmpId: null,
    anomalyCount: { error: 0, warn: 0, info: 0 },
    otTotalMinutes: 0,
    overtimeMonthlyAlert: "none",
    submittedAt: null,
    approvedAt: null,
    computedAt: null,
    ...extra,
  };
}

describe("網址 query", () => {
  it("讀：employee／period／status／dept（含舊參數 deptId）／anomaly／sheet；不合法的丟掉", () => {
    expect(readStatementsQuery("?employee=e1&period=2026-10&status=approved&dept=d2&anomaly=1")).toEqual({
      employee: "e1",
      period: "2026-10",
      status: "approved",
      dept: "d2",
      anomaly: true,
      sheet: null,
    });
    expect(readStatementsQuery("?period=2026-13&status=bogus&deptId=d9&sheet=abc")).toEqual({
      employee: null,
      period: null,
      status: "",
      dept: "d9",
      anomaly: false,
      sheet: "abc",
    });
    expect(readStatementsQuery("")).toMatchObject({ employee: null, period: null, status: "", dept: "", anomaly: false });
  });

  it("寫：只寫有值的；來回一致；不寫 sheet", () => {
    const q = { employee: "e1", period: "2026-10", status: "submitted" as const, dept: "d1", anomaly: true };
    const search = buildStatementsSearch(q);
    expect(search).toBe("?employee=e1&period=2026-10&status=submitted&dept=d1&anomaly=1");
    expect(readStatementsQuery(search)).toEqual({ ...q, sheet: null });
    expect(buildStatementsSearch({ employee: null, period: null, status: "", dept: "", anomaly: false })).toBe("");
  });
});

describe("員工清單", () => {
  const employees = [
    emp("e2", "A002", "李小華", { dept_id: "d2" }),
    emp("e1", "A001", "王小明"),
    emp("e3", "A003", "陳離職", { status: "terminated" }),
    emp("e4", "A004", "林已離有表", { status: "terminated" }),
  ];
  const sheets = [
    sheet("e1", { status: "manager_reviewed", anomalyCount: { error: 2, warn: 0, info: 0 } }),
    sheet("e2", { status: "approved", deptId: "d2", anomalyCount: { error: 0, warn: 1, info: 0 } }),
    sheet("e4", { status: "draft" }),
    sheet("x9", { employeeNo: "Z999", employeeName: "主檔外" }),
  ];

  it("在職全列、離職只列有月表的；主檔外的月表也列；在職在前、工號排序", () => {
    const rows = buildRoster(employees, sheets);
    expect(rows.map((r) => r.employeeId)).toEqual(["e1", "e2", "x9", "e4"]);
    expect(rows.find((r) => r.employeeId === "e1")?.sheet?.status).toBe("manager_reviewed");
    expect(rows.find((r) => r.employeeId === "e4")?.active).toBe(false);
  });

  it("篩選：狀態、部門、只看異常、關鍵字（工號／姓名，多字都要中）", () => {
    const rows = buildRoster(employees, sheets);
    const base = { status: "" as const, dept: "", anomaly: false, query: "" };
    expect(filterRoster(rows, { ...base, status: "approved" }).map((r) => r.employeeId)).toEqual(["e2"]);
    expect(filterRoster(rows, { ...base, dept: "d2" }).map((r) => r.employeeId)).toEqual(["e2"]);
    expect(filterRoster(rows, { ...base, anomaly: true }).map((r) => r.employeeId)).toEqual(["e1", "e2"]);
    expect(filterRoster(rows, { ...base, query: "a001" }).map((r) => r.employeeId)).toEqual(["e1"]);
    expect(filterRoster(rows, { ...base, query: "小 李" }).map((r) => r.employeeId)).toEqual(["e2"]);
  });
});

describe("狀態磚與動作", () => {
  it("計數只吃部門篩選；有 error 的張數", () => {
    const list = [
      sheet("a", { status: "manager_reviewed", anomalyCount: { error: 1, warn: 0, info: 0 } }),
      sheet("b", { status: "locked" }),
      sheet("c", { status: "locked", deptId: "d2" }),
    ];
    const all = statusStats(list, "");
    expect(all.total).toBe(3);
    expect(all.byStatus.locked).toBe(2);
    expect(all.byStatus.draft).toBe(0);
    expect(all.byStatus.manager_reviewed).toBe(1);
    expect(all.hasError).toBe(1);
    expect(statusStats(list, "d2")).toMatchObject({ total: 1, hasError: 0 });
  });

  it("只有 warn 的月表也算進「只看異常」張數，與勾選後的筆數同一條件", () => {
    const list = [
      sheet("a", { anomalyCount: { error: 1, warn: 0, info: 0 } }),
      sheet("b", { anomalyCount: { error: 0, warn: 2, info: 0 } }),
      sheet("c", { anomalyCount: { error: 0, warn: 0, info: 3 } }),
    ];
    expect(statusStats(list, "")).toMatchObject({ hasError: 1, anyAnomaly: 2 });
    expect(list.filter(hasAnomaly)).toHaveLength(2);
  });

  it("依狀態可用的動作與原詳細頁相同", () => {
    expect(sheetActions("manager_reviewed")).toEqual({ submit: false, review: false, approve: true, return: true, reopen: false, recompute: false });
    expect(sheetActions("submitted")).toEqual({ submit: false, review: true, approve: false, return: true, reopen: false, recompute: false });
    expect(sheetActions("approved")).toEqual({ submit: false, review: false, approve: false, return: true, reopen: true, recompute: false });
    expect(sheetActions("draft")).toEqual({ submit: true, review: false, approve: false, return: false, reopen: false, recompute: true });
    expect(sheetActions("returned")).toEqual({ submit: true, review: false, approve: false, return: false, reopen: false, recompute: true });
    expect(sheetActions("locked")).toEqual({ submit: false, review: false, approve: false, return: false, reopen: false, recompute: false });
  });
});

describe("需要處理什麼（todoSummary／只看需處理）", () => {
  const employees = [emp("e1", "A001", "甲"), emp("e2", "A002", "乙"), emp("e3", "A003", "丙"), emp("e4", "A004", "丁"), emp("e5", "A005", "戊"), emp("e6", "A006", "己")];
  const sheets = [
    sheet("e1", { status: "manager_reviewed" }), // 無異常可一鍵
    sheet("e2", { status: "manager_reviewed", anomalyCount: { error: 1, warn: 0, info: 0 } }),
    sheet("e3", { status: "submitted" }),
    sheet("e4", { status: "draft" }),
    sheet("e5", { status: "approved", anomalyCount: { error: 2, warn: 0, info: 0 } }),
    // e6 無月表
  ];
  const rows = buildRoster(employees, sheets);

  it("數字卡：待核准／可一鍵／異常／未送出／已完成，下一步先一鍵核准", () => {
    const t = todoSummary(rows, "");
    expect(t).toMatchObject({
      people: 6, noSheet: 1, notSubmitted: 1, waitingManager: 1, waitingApprove: 2,
      anomalyPeople: 1, done: 1, todo: 5, nextStep: "batch",
    });
    expect(t.cleanReadyIds).toEqual(["s-e1"]);
  });

  it("只看需處理：已核准的不出現，異常在最前面", () => {
    const out = filterRoster(rows, { status: "", dept: "", anomaly: false, query: "", todoOnly: true });
    expect(out.map((r) => r.employeeId)).toEqual(["e2", "e1", "e3", "e4", "e6"]);
  });

  it("月表狀態說明：每個狀態（含無月表）都有意思＋下一步，給滑鼠提示用", () => {
    for (const st of [...STATEMENT_STATUS_TILES, "none" as const]) {
      const h = SHEET_STATUS_HELP[st];
      expect(h.meaning && h.next).toBeTruthy();
      expect(sheetStatusTitle(st, "標籤")).toBe(`出勤月表・標籤：${h.meaning}\n下一步：${h.next}`);
    }
    expect(sheetStatusTitle("locked", "已鎖定")).toContain("不能再改");
  });

  it("下一步：全無月表→產生；全核准→去月結發薪；只剩待主管審→審核中心", () => {
    expect(todoSummary(buildRoster(employees, []), "").nextStep).toBe("generate");
    const done = buildRoster(employees.slice(0, 2), [sheet("e1", { status: "locked" }), sheet("e2", { status: "approved" })]);
    expect(todoSummary(done, "").nextStep).toBe("payroll");
    const mgr = buildRoster(employees.slice(0, 1), [sheet("e1", { status: "submitted" })]);
    expect(todoSummary(mgr, "").nextStep).toBe("manager");
  });
});
