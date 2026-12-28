import { describe, expect, it } from "vitest";
import {
  filterRoster,
  lockBlockersOf,
  PAY_STATUS_INFO,
  PAY_STATUS_ORDER,
  payStatusCounts,
  payStatusOf,
  payStatusTitle,
  payslipCell,
  rosterCounts,
  rowBadges,
  sortRosterForAdmin,
  settlementCell,
  sheetCell,
  stepViews,
  type PeriodEmployeeRow,
} from "../payroll-month-api";

// ⚠️ 假資料（repo 公開）。
function row(id: string, over: Partial<PeriodEmployeeRow> = {}): PeriodEmployeeRow {
  return {
    employeeId: id,
    employeeName: `員工${id}`,
    empNo: `E${id}`,
    status: "active",
    employedInPeriod: true,
    sheet: { id: `s${id}`, status: "approved", ready: true },
    pendingRequests: { total: 0, byKind: {} },
    unsettledLeaves: 0,
    undecidedLateReports: 0,
    submittedExpenses: { count: 0, amount: 0 },
    openAdvances: 0,
    payslip: { id: `p${id}`, status: "finalized", required: true, stale: [], sentAt: null, net: 30000 },
    blockers: [],
    reminders: [],
    ready: true,
    ...over,
  };
}

const rows = [
  row("1"),
  row("2", { blockers: ["sheets", "payslips"], ready: false, sheet: { id: "s2", status: "submitted", ready: false }, payslip: { id: "p2", status: "draft", required: true, stale: ["fixed_allowances"], sentAt: null, net: 100 } }),
  row("3", { reminders: ["pending_requests"], pendingRequests: { total: 2, byKind: { leave: 2 } }, payslip: { id: "p3", status: "finalized", required: true, stale: [], sentAt: "2026-10-01T00:00:00Z", net: 1 } }),
  row("4", { payslip: { id: null, status: "none", required: false, stale: [], sentAt: null, net: null } }),
];

describe("月結發薪：篩選與計數", () => {
  it("全部／未就緒／已就緒／有提醒＋關鍵字（工號或姓名）", () => {
    expect(filterRoster(rows, "all", "").map((r) => r.employeeId)).toEqual(["1", "2", "3", "4"]);
    expect(filterRoster(rows, "blocked", "").map((r) => r.employeeId)).toEqual(["2"]);
    expect(filterRoster(rows, "ready", "").map((r) => r.employeeId)).toEqual(["1", "3", "4"]);
    expect(filterRoster(rows, "reminders", "").map((r) => r.employeeId)).toEqual(["3"]);
    expect(filterRoster(rows, "all", "e3").map((r) => r.employeeId)).toEqual(["3"]);
    expect(filterRoster(rows, "all", "員工4").map((r) => r.employeeId)).toEqual(["4"]);
    expect(rosterCounts(rows)).toEqual({ all: 4, blocked: 1, ready: 3, reminders: 1 });
  });
  it("待處理排前面：未就緒 → 有提醒 → 已就緒，同組維持原順序", () => {
    expect(sortRosterForAdmin(rows).map((r) => r.employeeId)).toEqual(["2", "3", "1", "4"]);
  });
});

describe("月結發薪：步驟條", () => {
  it("①檢查待辦不算薪資單、②③只算應有薪資單的人、④只算已定案的、⑤看月份狀態", () => {
    const steps = stepViews(rows, "open");
    expect(steps.map((s) => [s.key, s.progress, s.done])).toEqual([
      ["check", "3/4", false],
      ["run", "3/3", true],
      ["finalize", "2/3", false],
      ["send", "1/2", false],
      ["lock", "未鎖定", false],
    ]);
    expect(stepViews(rows, "closed")[4]).toMatchObject({ progress: "已鎖定", done: true });
  });
});

describe("月結發薪：鎖定卡住清單與儲存格", () => {
  it("列出卡在誰、哪一項", () => {
    expect(lockBlockersOf(rows)).toEqual([{ employeeId: "2", label: "E2 · 員工2", items: ["出勤月表未核准", "薪資單未定案"] }]);
  });

  it("儲存格文字與顏色", () => {
    expect(sheetCell(rows[1])).toEqual({ text: "待主管", tone: "bad" });
    expect(sheetCell(row("x", { sheet: null }))).toEqual({ text: "—", tone: "none" });
    expect(payslipCell(rows[1])).toEqual({ text: "需重算 100", tone: "bad" });
    expect(payslipCell(rows[0]).tone).toBe("ok");
    expect(payslipCell(row("y", { payslip: { id: null, status: "none", required: true, stale: [], sentAt: null, net: null } }))).toEqual({ text: "未產生", tone: "bad" });
    expect(settlementCell(row("z", { unsettledLeaves: 1, submittedExpenses: { count: 2, amount: 9 } }))).toEqual({ text: "假單 1、報銷 2 未處理", tone: "bad" });
    expect(settlementCell(row("w", { openAdvances: 1 }))).toEqual({ text: "預支 1 未沖", tone: "ok" });
  });
});

describe("月結發薪：沒薪資設定＝提醒、徽章與明細一致（2026-12-27 查證）", () => {
  const gapNone = { kind: "none" as const, label: "還沒有薪資設定" };
  const gapIncomplete = { kind: "incomplete" as const, label: "月薪制缺本薪" };

  it("沒薪資設定的人算「有提醒」（篩選與計數），但不影響待處理／已完成", () => {
    const list = [row("1"), row("2", { salaryGap: gapNone, payslip: { id: null, status: "none", required: false, stale: [], sentAt: null, net: null } })];
    expect(filterRoster(list, "reminders", "").map((r) => r.employeeId)).toEqual(["2"]);
    expect(rosterCounts(list)).toEqual({ all: 2, blocked: 0, ready: 2, reminders: 1 });
    // 舊 API reminders 已帶 salary_gap 時一樣只算一次。
    expect(rosterCounts([row("3", { salaryGap: gapNone, reminders: ["salary_gap"] })]).reminders).toBe(1);
  });

  it("徽章：沒設定＝黃色提醒、不加「已完成」；設定未填完整不寫成沒設定", () => {
    expect(rowBadges(row("1", { salaryGap: gapNone }))).toEqual([{ text: "沒薪資設定", tone: "warn" }]);
    expect(rowBadges(row("2", { salaryGap: gapIncomplete, ready: false, blockers: ["payslips"], payslip: { id: null, status: "none", required: true, stale: [], sentAt: null, net: null } }))).toEqual([
      { text: "薪資設定未填完整", tone: "warn" },
      { text: "薪資單未產生", tone: "bad" },
    ]);
  });

  it("徽章：薪資單未產生／草稿未定案要有原因，不只寫「待處理」", () => {
    const base = { ready: false, blockers: ["payslips" as const] };
    expect(rowBadges(row("1", { ...base, payslip: { id: null, status: "none", required: true, stale: [], sentAt: null, net: null } }))).toEqual([{ text: "薪資單未產生", tone: "bad" }]);
    expect(rowBadges(row("2", { ...base, payslip: { id: "p2", status: "draft", required: true, stale: [], sentAt: null, net: 1 } }))).toEqual([{ text: "薪資單未定案", tone: "bad" }]);
    expect(rowBadges(row("3"))).toEqual([{ text: "✓ 已完成", tone: "ok" }]);
  });

  it("薪資單欄：沒設定／未填完整直接寫原因，應有薪資單的人用紅色", () => {
    const none = { id: null, status: "none" as const, stale: [], sentAt: null, net: null };
    expect(payslipCell(row("1", { salaryGap: gapNone, payslip: { ...none, required: false } }))).toEqual({ text: "還沒有薪資設定", tone: "warn" });
    expect(payslipCell(row("2", { salaryGap: gapIncomplete, payslip: { ...none, required: true } }))).toEqual({ text: "月薪制缺本薪", tone: "bad" });
  });

  it("薪資狀態：一人一個狀態（沒設定／未產生／需重算／草稿／已定案／已寄送／已鎖定／不需發薪）", () => {
    const none = { id: null, status: "none" as const, stale: [], sentAt: null, net: null };
    const slip = (over: Partial<PeriodEmployeeRow["payslip"]>) => ({ id: "p", status: "draft" as const, required: true, stale: [], sentAt: null, net: 1, ...over });
    expect(payStatusOf(row("1", { salaryGap: gapNone, payslip: { ...none, required: false } }), "open")).toBe("no_setup");
    expect(payStatusOf(row("2", { payslip: { ...none, required: true } }), "open")).toBe("none");
    expect(payStatusOf(row("3", { payslip: { ...none, required: false } }), "open")).toBe("not_required");
    expect(payStatusOf(row("4", { payslip: slip({ stale: ["pension_settings"] }) }), "open")).toBe("stale");
    expect(payStatusOf(row("5", { payslip: slip({}) }), "open")).toBe("draft");
    expect(payStatusOf(row("6", { payslip: slip({ status: "finalized" }) }), "open")).toBe("finalized");
    expect(payStatusOf(row("7", { payslip: slip({ status: "finalized", sentAt: "2026-12-05T00:00:00Z" }) }), "reopened")).toBe("sent");
    // 已鎖定＝該月已月結鎖定而且這張已定案；鎖定的月份裡沒薪資單的人不會被寫成已鎖定。
    expect(payStatusOf(row("8", { payslip: slip({ status: "finalized" }) }), "closed")).toBe("locked");
    expect(payStatusOf(row("9", { payslip: { ...none, required: false } }), "closed")).toBe("not_required");
    // 已有草稿的人即使設定有缺，也照薪資單的實際狀態顯示。
    expect(payStatusOf(row("10", { salaryGap: gapIncomplete, payslip: slip({}) }), "open")).toBe("draft");
  });

  it("薪資狀態：人數統計加總＝總人數；每個狀態都有說明（意思＋下一步）給滑鼠提示用", () => {
    const counts = payStatusCounts(rows, "open");
    expect(counts).toMatchObject({ finalized: 1, stale: 1, sent: 1, not_required: 1, locked: 0 });
    expect(Object.values(counts).reduce((a, b) => a + b, 0)).toBe(rows.length);
    expect(payStatusCounts(rows, "closed")).toMatchObject({ locked: 2, finalized: 0, sent: 0 });
    for (const k of PAY_STATUS_ORDER) {
      const info = PAY_STATUS_INFO[k];
      expect(info.label && info.meaning && info.next).toBeTruthy();
      expect(payStatusTitle(k)).toBe(`${info.label}：${info.meaning}\n下一步：${info.next}`);
    }
    expect(payStatusTitle("locked")).toContain("不能再改");
  });

  it("步驟條 0/0 不算完成（沒有應有薪資單的人時，執行／定案不能亮綠）", () => {
    const steps = stepViews([row("1", { salaryGap: gapNone, payslip: { id: null, status: "none", required: false, stale: [], sentAt: null, net: null } })], "open");
    expect(steps.slice(1, 3).map((x) => [x.progress, x.done])).toEqual([["0/0", false], ["0/0", false]]);
    expect(stepViews([], "open")[0]).toMatchObject({ progress: "0/0", done: false });
  });
});
