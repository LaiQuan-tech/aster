import { describe, expect, it } from "vitest";
import {
  attentionGroups,
  defaultPayrollPeriod,
  finalizeAllPlan,
  isBigChange,
  netPartDiffs,
  noPayslipText,
  reviewItems,
  runNotes,
  runSummaryText,
  type AttentionInput,
  type SlipLike,
} from "../payroll-attention";
import { apiErrorMessage } from "../api-client";
import type { PeriodEmployeeRow, RunCheck } from "../payroll-month-api";

// ⚠️ 識別碼與金額都是假值。
const row = (employeeId: string, over: Partial<PeriodEmployeeRow> = {}): PeriodEmployeeRow => ({
  employeeId,
  employeeName: `測試${employeeId}`,
  empNo: null,
  status: "active",
  employedInPeriod: true,
  sheet: { id: `s-${employeeId}`, status: "approved", ready: true },
  pendingRequests: { total: 0, byKind: {} },
  unsettledLeaves: 0,
  undecidedLateReports: 0,
  submittedExpenses: { count: 0, amount: 0 },
  openAdvances: 0,
  payslip: { id: `p-${employeeId}`, status: "draft", required: true, stale: [], sentAt: null, net: 40000 },
  salaryGap: null,
  blockers: [],
  reminders: [],
  ready: true,
  ...over,
});
const slip = (employee_id: string, net: number, b: Record<string, unknown> = {}): SlipLike => ({ employee_id, status: "draft", gross: net, breakdown: { net, base: net, ...b } });
const check = (over: Partial<RunCheck> = {}): RunCheck => ({ period: "2026-12", blocked: [], outdatedDrafts: [], ...over });
const input = (over: Partial<AttentionInput> = {}): AttentionInput => ({ period: "2026-12", rows: [], payslips: [], previous: [], check: check(), locked: false, ...over });

describe("需要看一眼", () => {
  it("要同時超過 20% 和 3,000 元；剛好等於不算；上月是 0 只看金額", () => {
    expect(isBigChange(40000, 48000)).toBe(false); // 剛好 20%
    expect(isBigChange(40000, 48001)).toBe(true);
    expect(isBigChange(40000, 31999)).toBe(true);
    expect(isBigChange(10000, 13000)).toBe(false); // 30% 但剛好 3,000
    expect(isBigChange(10000, 13001)).toBe(true);
    expect(isBigChange(100000, 110000)).toBe(false); // 金額大但只有 10%
    expect(isBigChange(0, 3001)).toBe(true);
    expect(isBigChange(0, 3000)).toBe(false);
  });

  it("說明差在哪些項目：扣項方向相反、對不起來的列「其他」、合計等於實發差", () => {
    const prev = slip("a", 40000, { base: 41000, laborInsurance: 1000 });
    const cur = slip("a", 30000, { base: 41000, overtimePay: 500, laborInsurance: 1000, leaveDeduction: 10000 });
    const diffs = netPartDiffs(prev, cur);
    expect(diffs).toEqual([
      { label: "請假扣款", diff: -10000 },
      { label: "加班費", diff: 500 },
      { label: "其他", diff: -500 },
    ]);
    expect(diffs.reduce((s, d) => s + d.diff, 0)).toBe(-10000);
    expect(reviewItems([prev], [cur])[0]!.text).toBe("上月 40,000 → 本月 30,000（−10,000）：請假扣款 −10,000、加班費 +500、其他 −500");
  });

  it("實發為負（沒有上月也列）、上月有這月沒有；新進員工不列", () => {
    const items = reviewItems([slip("gone", 30000)], [slip("neg", -200), slip("new", 40000)]);
    expect(items.map((i) => i.employeeId)).toEqual(["neg", "gone"]);
    expect(items[0]!.text).toContain("實發是負的（−200）");
    expect(items[1]!.text).toBe("上月有薪資單（實發 30,000），這個月沒有");
  });

  it("這個月一張都還沒算 → 不會把所有人列成「這個月沒有」", () => {
    expect(reviewItems([slip("a", 30000)], [])).toEqual([]);
  });

  it("金額是字串、舊薪資單沒有 breakdown 也能比", () => {
    expect(reviewItems([{ employee_id: "a", status: "finalized", gross: "40000", breakdown: null }], [slip("a", 20000)])).toHaveLength(1);
  });
});

describe("清單", () => {
  it("都沒事 → 沒有任何清單", () => {
    expect(attentionGroups(input({ rows: [row("a")], payslips: [slip("a", 40000)], previous: [slip("a", 40000)] }))).toEqual([]);
  });

  it("各清單的人、原因與直達連結", () => {
    const groups = attentionGroups(
      input({
        rows: [
          row("gap", { salaryGap: { kind: "none", label: "還沒有薪資設定" } }),
          row("unap", { sheet: { id: "s", status: "submitted", ready: false } }),
          row("anom", { sheet: { id: "s", status: "draft", ready: false } }),
          row("fin", { sheet: { id: "s", status: "submitted", ready: false }, payslip: { ...row("x").payslip, status: "finalized" } }),
        ],
        payslips: [slip("ins", 40000, { insuredSalaryMissing: true }), slip("not", 40000, { insuredSalary: { laborDays: 0, laborSource: "not_insured", healthSource: "not_insured" } })],
        check: check({
          blocked: [{ employeeId: "anom", reason: "anomalies_unacknowledged", count: 5, messages: ["12-06 缺下班卡"], hasDraft: true }],
          outdatedDrafts: [{ employeeId: "old", reason: "出勤或請假有異動" }],
        }),
      }),
    );
    const of = (key: string) => groups.find((g) => g.key === key)?.items ?? [];
    expect(groups.map((g) => g.key)).toEqual(["skipped", "salary", "rerun", "unapproved", "uninsured"]);
    expect(of("skipped")[0]).toMatchObject({ employeeId: "anom", href: "/admin/attendance-statements?employee=anom&period=2026-12#anomalies-error" });
    expect(of("skipped")[0]!.text).toContain("5 項：12-06 缺下班卡 等。現有草稿是之前算的");
    expect(of("salary")).toEqual([{ employeeId: "gap", text: "還沒有薪資設定", href: "/admin/employees/gap?tab=salary", action: "填薪資設定" }]);
    expect(of("rerun")).toEqual([{ employeeId: "old", text: "出勤或請假有異動", href: null, action: "去重算" }]);
    // 會被略過的人、已定案的人都不重複列
    expect(of("unapproved").map((i) => i.employeeId)).toEqual(["unap"]);
    // 申報不在本公司投保的不算漏
    expect(of("uninsured").map((i) => i.employeeId)).toEqual(["ins"]);
  });

  it("加班超過上限、月表還沒核准：獨立一組，不和「不會算薪資」「月表還沒核准」混在一起", () => {
    const groups = attentionGroups(
      input({ rows: [row("cap", { sheet: { id: "s", status: "submitted", ready: false } })], check: check({ finalizeBlocked: [{ employeeId: "cap", beyondCapMinutes: 250 }] }) }),
    );
    expect(groups.map((g) => g.key)).toEqual(["beyondCap"]);
    expect(groups[0]!.items[0]).toMatchObject({ employeeId: "cap", href: "/admin/attendance-statements?employee=cap&period=2026-12#approve" });
    expect(groups[0]!.items[0]!.text).toContain("超過每月上限 4 小時 10 分");
    expect(groups[0]!.items[0]!.text).toContain("請先核准月表、重跑薪資再定案");
  });

  it("已鎖定的月份只留「需要看一眼」", () => {
    const groups = attentionGroups(input({ locked: true, rows: [row("gap", { salaryGap: { kind: "none", label: "x" } })], payslips: [slip("a", -1)] }));
    expect(groups.map((g) => g.key)).toEqual(["review"]);
  });

  it("上月讀不到 → 只列實發為負", () => {
    expect(attentionGroups(input({ previous: null, payslips: [slip("a", -1), slip("b", 90000)] }))[0]!.items.map((i) => i.employeeId)).toEqual(["a"]);
  });
});

describe("執行結果", () => {
  const result = {
    generated: 8,
    skipped: ["f", "a"],
    skippedDetails: [{ employeeId: "f", reason: "finalized" }, { employeeId: "a", reason: "anomalies_unacknowledged" }],
    warnings: [{ employeeId: "w", code: "late_undecided", message: "遲到說明還沒決定" }, { employeeId: "n", code: "negative_net", message: "x" }],
    missingPensionWage: ["p"],
    statutoryWarnings: ["費率待公告"],
  } as unknown as Parameters<typeof runSummaryText>[1];

  it("一句話摘要", () => {
    expect(runSummaryText("2026-12", result)).toBe("2026-12 薪資算好了 8 位；已定案的 1 位不重算；1 位沒有算，原因列在下面");
  });

  it("其他提醒逐列；已在清單裡的不重複", () => {
    const groups = attentionGroups(input({ check: check({ blocked: [{ employeeId: "a", reason: "anomalies_unacknowledged", count: 1, messages: ["x"], hasDraft: false }] }) }));
    expect(runNotes(result, "2026-12", groups).map((n) => n.employeeId)).toEqual(["w", "p", null]);
    // 清單沒讀到時，略過的人仍要列出來
    expect(runNotes(result, "2026-12", []).map((n) => n.employeeId)).toEqual(["a", "w", "p", null]);
  });
});

describe("全部定案", () => {
  const draft = (employee_id: string, status = "draft") => ({ id: `p-${employee_id}`, employee_id, status });
  const name = (id: string) => `測試${id}`;
  const blocked = (employeeId: string, reason: RunCheck["blocked"][number]["reason"], messages: string[] = []) => ({ employeeId, reason, count: messages.length || 1, messages, hasDraft: true });

  it("排除會被略過的人與要重算的草稿，寫明是誰、為什麼；已定案的不算", () => {
    const plan = finalizeAllPlan(
      "2026-12",
      [draft("a"), draft("b"), draft("c"), draft("d"), draft("e", "finalized"), draft("f")],
      check({
        blocked: [blocked("a", "beyond_cap_sheet_not_approved"), blocked("b", "anomalies_unacknowledged", ["12-03 缺下班卡"]), blocked("b", "sheet_not_approved"), blocked("e", "sheet_not_approved")],
        outdatedDrafts: [{ employeeId: "c", reason: "出勤或請假有異動" }],
      }),
      name,
    );
    expect(plan.ids).toEqual(["p-d", "p-f"]);
    expect(plan.text).toBe(
      [
        "確定將 2026-12 的 2 張草稿定案？定案後不可再重算。",
        "",
        "這次不會定案的 3 位（維持草稿；處理完、重新執行薪資後再定案）：",
        "・測試a：有「超過加班上限另外給付」的紀錄，但月表還沒核准，照算會重複給付",
        "・測試b：出勤待確認還沒填說明 1 項：12-03 缺下班卡；出勤月表還沒核准",
        "・測試c：草稿要重算：出勤或請假有異動",
      ].join("\n"),
    );
    expect(plan.text).not.toContain("也會一起定案");
  });

  it("加班超過上限、月表還沒核准的人也排除並寫明原因", () => {
    const plan = finalizeAllPlan("2026-12", [draft("a"), draft("b")], check({ finalizeBlocked: [{ employeeId: "a", beyondCapMinutes: 240 }] }), name);
    expect(plan.ids).toEqual(["p-b"]);
    expect(plan.excluded).toEqual([{ employeeId: "a", reason: expect.stringContaining("請先核准月表、重跑薪資再定案") }]);
  });

  it("沒有人有問題：只有一句確認", () => {
    const plan = finalizeAllPlan("2026-12", [draft("a")], check(), name);
    expect(plan).toEqual({ ids: ["p-a"], excluded: [], text: "確定將 2026-12 的 1 張草稿定案？定案後不可再重算。" });
  });

  it("沒讀到檢查結果：提示無法先排除，全部送出由後端擋", () => {
    const plan = finalizeAllPlan("2026-12", [draft("a"), draft("b")], null, name);
    expect(plan.ids).toEqual(["p-a", "p-b"]);
    expect(plan.text).toContain("沒有讀到「哪些人有問題」");
    expect(plan.text).toContain("系統仍會擋下");
  });

  it("全部都有問題：沒有可以定案的草稿；人多只列 10 位", () => {
    const many = Array.from({ length: 12 }, (_, i) => String(i));
    const plan = finalizeAllPlan("2026-12", many.map((id) => draft(id)), check({ blocked: many.map((id) => blocked(id, "sheet_not_approved")) }), name);
    expect(plan.ids).toEqual([]);
    expect(plan.text).toContain("沒有可以定案的草稿");
    expect(plan.text).toContain("還有 2 位");
  });

  it("後端 409：顯示伺服器附的白話中文，不是代碼", () => {
    const message = "2026-12 還有 1 項出勤異常沒有填說明（12-03 缺下班卡），不能定案。";
    const err = Object.assign(new Error("[409] anomalies_unacknowledged"), { status: 409, code: "anomalies_unacknowledged", serverMessage: message });
    expect(apiErrorMessage(err, "定案失敗")).toBe(message);
  });
});

describe("預設月份", () => {
  const prev = (period: string, status: "open" | "closed", hasSheet: boolean) => ({ period, status, employees: [row("a", { sheet: hasSheet ? row("a").sheet : { id: null, status: "missing", ready: false } })] });
  it("上個月未鎖定且有月表 → 上個月；跨年 1 月 → 去年 12 月", () => {
    expect(defaultPayrollPeriod("2026-12", prev("2026-11", "open", true))).toBe("2026-11");
    expect(defaultPayrollPeriod("2027-01", prev("2026-12", "open", true))).toBe("2026-12");
  });
  it("已鎖定、沒有月表、讀不到 → 當月", () => {
    expect(defaultPayrollPeriod("2027-01", prev("2026-12", "closed", true))).toBe("2027-01");
    expect(defaultPayrollPeriod("2027-01", prev("2026-12", "open", false))).toBe("2027-01");
    expect(defaultPayrollPeriod("2027-01", null)).toBe("2027-01");
  });
});

it("沒有薪資單時的說明：沒有設定、沒填好、還沒算、不在職", () => {
  const none = { ...row("a").payslip, status: "none" as const, required: false };
  expect(noPayslipText(row("a", { payslip: none, salaryGap: { kind: "none", label: "x" } }))).toContain("還沒有薪資設定");
  expect(noPayslipText(row("a", { payslip: { ...none, required: true }, salaryGap: { kind: "incomplete", label: "月薪制缺本薪" } }))).toContain("月薪制缺本薪");
  expect(noPayslipText(row("a", { payslip: { ...none, required: true } }))).toContain("尚未產生薪資單");
  expect(noPayslipText(row("a", { payslip: none, employedInPeriod: false }))).toContain("不在職");
});
