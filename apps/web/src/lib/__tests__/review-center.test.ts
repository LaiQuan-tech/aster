import { describe, expect, it } from "vitest";
import type { ExpenseClaim, JobRequisition, Offer } from "../admin-api";
import type { SheetListItem } from "../attendance-sheets-api";
import type { BonusRunDetail } from "../bonus-api";
import type { VendorBankChangeRequest } from "../company-api";
import type { PendingDisbursementApproval } from "../disbursements-api";
import type { PendingApproval } from "../ess-api";
import type { KpiReview } from "../kpi-api";
import type { LateReport } from "../late-reports-api";
import type { SettlementItem } from "../leave-settlement-api";
import type { ProfileChangeRequest } from "../people-extras-api";
import {
  buildReviewQueue,
  countReviewQueue,
  filterReviewQueue,
  previousPeriod,
  relativeWaiting,
  validateReviewNote,
  type ReviewSources,
} from "../review-center";

// 全部假資料；只填組裝會讀的欄位，其餘以 cast 補齊型別。
const form = (over: Partial<PendingApproval> = {}): PendingApproval =>
  ({
    id: "f1",
    kind: "leave",
    leave_type_name: "病假",
    employee_name: "王小明",
    department_name: "工程部",
    start_at: "2026-12-28T01:00:00Z",
    end_at: "2026-12-28T09:00:00Z",
    hours: 8,
    reason: "感冒",
    remark: null,
    location: null,
    agent_name: null,
    segments: null,
    payout: null,
    trip_type: null,
    current_step: 1,
    total_steps: 2,
    created_at: "2026-12-26T01:00:00Z",
    ...over,
  }) as PendingApproval;

const disbursement = (over: Partial<PendingDisbursementApproval> = {}): PendingDisbursementApproval =>
  ({
    id: "d1",
    disbursementNo: "AT-1",
    amount: 12000,
    payeeName: "甲廠商",
    allocationLabel: "P1 第1期",
    purpose: "工程款",
    note: null,
    submittedByName: "會計阿美",
    createdByName: null,
    currentStepOrder: 2,
    totalSteps: 2,
    mine: true,
    submittedAt: "2026-12-25T01:00:00Z",
    createdAt: "2026-12-24T01:00:00Z",
    ...over,
  }) as PendingDisbursementApproval;

const late = (over: Partial<LateReport> = {}): LateReport => ({
  id: "l1",
  employeeId: "e1",
  employeeName: "李小華",
  workDate: "2026-12-24",
  punchAt: "2026-12-24T01:20:00Z",
  lateMinutes: 20,
  reason: "塞車",
  decision: null,
  decidedByEmpId: null,
  decidedByName: null,
  decidedAt: null,
  decisionNote: null,
  ...over,
});

const sheet = (over: Partial<SheetListItem> = {}): SheetListItem => ({
  id: "s1",
  employeeId: "e1",
  employeeName: "王小明",
  employeeNo: "001",
  department: "工程部",
  deptId: "dept1",
  period: "2026-11",
  status: "submitted",
  managerEmpId: "m1",
  anomalyCount: { error: 1, warn: 2, info: 0 },
  otTotalMinutes: 90,
  overtimeMonthlyAlert: "none",
  submittedAt: "2026-12-02T01:00:00Z",
  approvedAt: null,
  computedAt: null,
  ...over,
});

const expense = (over: Partial<ExpenseClaim> = {}): ExpenseClaim => ({
  id: "x1",
  employee_id: "e1",
  category_id: "cat1",
  nature: "reimbursement",
  amount: "350",
  incurred_on: "2026-12-20",
  period: "2026-12",
  note: "計程車",
  status: "submitted",
  status_reason: null,
  settlement_id: null,
  ...over,
});

const settlement = (over: Partial<SettlementItem> = {}): SettlementItem => ({
  id: "ls1",
  employee: { id: "e1", name: "王小明", employeeNo: "001", departmentName: "工程部" },
  leaveType: { id: "lt1", name: "特休", deductRate: 0 },
  startDate: "2026-12-10",
  endDate: "2026-12-10",
  hours: 8,
  requiresAttachment: false,
  attachmentCount: 0,
  settledAt: null,
  settledBy: null,
  settledPeriod: null,
  crossMonth: false,
  ...over,
});

const bonus = (over: Partial<BonusRunDetail> = {}): BonusRunDetail =>
  ({
    run: {
      id: "b1",
      label: "2026Q4",
      asOf: "2026-12-31",
      status: "pending_approval",
      totals: { amount: 100000, billingAmount: 5000, employeeCount: 3, projectCount: 2 },
      note: null,
      submittedAt: "2026-12-26T02:00:00Z",
      createdAt: "2026-12-25T02:00:00Z",
    },
    items: [],
    snapshot: null,
    ...over,
  }) as BonusRunDetail;

const vendorBank = (over: Partial<VendorBankChangeRequest> = {}): VendorBankChangeRequest => ({
  id: "v1",
  vendorId: "vendor1",
  vendorName: "甲廠商",
  status: "pending",
  reason: "換銀行",
  requestedByEmpId: "e9",
  requestedByName: "會計阿美",
  decidedByEmpId: null,
  decidedByName: null,
  decidedAt: null,
  decisionNote: null,
  createdAt: "2026-12-23T01:00:00Z",
  old: { bankCode: "004", bankName: "臺灣銀行", bankAccount: "111122223333", accountHolder: "甲廠商" },
  new: { bankCode: "822", bankName: "中國信託", bankAccount: "999988887777", accountHolder: "甲廠商" },
  canDecide: true,
  canCancel: false,
  ...over,
});

const profile = (over: Partial<ProfileChangeRequest> = {}): ProfileChangeRequest => ({
  id: "p1",
  employee_id: "e1",
  requested_by_emp_id: "e1",
  status: "pending",
  reviewed_by_emp_id: null,
  reviewed_at: null,
  review_comment: null,
  created_at: "2026-12-22T01:00:00Z",
  employeeName: "王小明",
  reviewedByName: null,
  fields: [{ column: "phone", label: "手機", from: "0911", to: "0922" }],
  ...over,
});

const offer = (over: Partial<Offer> = {}): Offer => ({
  id: "o1",
  candidate_id: "c1",
  salary: "60000",
  start_date: "2027-01-05",
  status: "draft",
  note: null,
  ...over,
});

const requisition = (over: Partial<JobRequisition> = {}): JobRequisition => ({
  id: "r1",
  tenant_id: "t1",
  title: "前端工程師",
  dept_id: null,
  headcount: 2,
  employment_type: "full_time",
  description: null,
  status: "pending_approval",
  is_internal: false,
  created_at: "2026-12-21T01:00:00Z",
  ...over,
});

const kpi = (over: Partial<KpiReview> = {}): KpiReview => ({
  id: "k1",
  employee_id: "e1",
  reviewer_emp_id: "m1",
  template_id: "tpl1",
  period: "2026-Q4",
  scores: [],
  total_score: "88.5",
  status: "submitted",
  created_at: "2026-12-01T01:00:00Z",
  updated_at: "2026-12-20T01:00:00Z",
  ...over,
});

function allSources(): ReviewSources {
  return {
    forms: [form()],
    disbursements: [disbursement(), disbursement({ id: "d2", mine: false })],
    late: { canDecide: true, lateReports: [late()] },
    sheets: [sheet(), sheet({ id: "s2", status: "manager_reviewed", period: "2026-12" }), sheet()],
    expenses: [expense(), expense({ id: "x2", status: "settled" })],
    leaveSettlement: { period: "2026-12", items: [settlement()] },
    bonus: { canApprove: true, runs: [bonus()] },
    vendorBankChanges: [vendorBank(), vendorBank({ id: "v2", canDecide: false })],
    profileChanges: [profile()],
    offers: [offer(), offer({ id: "o2", status: "approved" })],
    requisitions: [requisition()],
    kpiReviews: [kpi()],
    announcements: [
      { id: "a1", title: "工作規則", createdAt: "2026-12-01T01:00:00Z", pendingCount: 5 },
      { id: "a2", title: "已簽完", createdAt: "2026-12-01T01:00:00Z", pendingCount: 0 },
    ],
    employeeName: (id) => ({ e1: "001 · 王小明", m1: "主管阿國" })[id] ?? null,
    expenseCategoryName: () => "交通",
    candidateName: () => "候選人小美",
  };
}

describe("buildReviewQueue", () => {
  it("收齊全部來源，權限旗標過濾（mine／canDecide／狀態）且月表去重", () => {
    const items = buildReviewQueue(allSources());
    const counts = countReviewQueue(items);
    expect(counts.total).toBe(14);
    expect(counts.byKind).toMatchObject({
      form: 1, disbursement: 1, late: 1, sheet: 2, expense: 1, leave_settlement: 1,
      bonus: 1, vendor_bank: 1, profile: 1, offer: 1, requisition: 1, kpi: 1, announcement: 1,
    });
    expect(counts.kinds.map((k) => k.kind)).toEqual([
      "form", "disbursement", "late", "sheet", "expense", "leave_settlement",
      "bonus", "vendor_bank", "profile", "offer", "requisition", "kpi", "announcement",
    ]);
  });

  it("每筆都有標題／對象／明細連結；等最久的在最上面", () => {
    const items = buildReviewQueue(allSources());
    for (const item of items) {
      expect(item.title.length).toBeGreaterThan(0);
      expect(item.subject.length).toBeGreaterThan(0);
      expect(item.detailHref.startsWith("/admin/")).toBe(true);
    }
    const times = items.map((i) => (i.createdAt ? Date.parse(i.createdAt) : null)).filter((t) => t !== null);
    expect(times).toEqual([...times].sort((a, b) => (a as number) - (b as number)));
    expect(items[items.length - 1].kind).toBe("offer"); // 沒有時間排最後
  });

  it("動作照原意命名：報銷只有退件、核銷／定案／影響全勤、招募只核准、公告無動作", () => {
    const items = buildReviewQueue(allSources());
    const actionsOf = (kind: string) => items.find((i) => i.kind === kind)?.actions.map((a) => a.label);
    expect(actionsOf("form")).toEqual(["核准", "駁回"]);
    expect(actionsOf("disbursement")).toEqual(["核准放款", "退回"]);
    expect(actionsOf("late")).toEqual(["影響全勤", "不影響全勤"]);
    expect(actionsOf("expense")).toEqual(["退件"]);
    expect(actionsOf("leave_settlement")).toEqual(["核銷"]);
    expect(actionsOf("kpi")).toEqual(["定案"]);
    expect(actionsOf("offer")).toEqual(["核准"]);
    expect(actionsOf("requisition")).toEqual(["核准開放"]);
    expect(actionsOf("announcement")).toEqual([]);
    expect(items.find((i) => i.kind === "expense")?.statusNote).toContain("待處理");
    expect(items.find((i) => i.kind === "announcement")?.subject).toBe("待簽 5 人");
  });

  it("canDecide／canApprove 為 false 整類不收；自己的遲到與自己送審的獎金保留但不能按", () => {
    expect(buildReviewQueue({ late: { canDecide: false, lateReports: [late()] } })).toEqual([]);
    expect(buildReviewQueue({ bonus: { canApprove: false, runs: [bonus()] } })).toEqual([]);

    const ownLate = buildReviewQueue({ late: { canDecide: true, lateReports: [late({ own: true })] } });
    expect(ownLate).toHaveLength(1);
    expect(ownLate[0].canAct).toBe(false);
    expect(ownLate[0].actions).toEqual([]);
    expect(ownLate[0].statusNote).toContain("自己的遲到說明");

    const locked = buildReviewQueue({ late: { canDecide: true, lateReports: [late({ lockedReason: "period_closed" })] } });
    expect(locked[0].canAct).toBe(false);

    const selfBonus = buildReviewQueue({ bonus: { canApprove: true, runs: [bonus({ selfSubmitted: true })] } });
    expect(selfBonus[0].canAct).toBe(false);
    expect(selfBonus[0].actions).toEqual([]);
  });

  it("月表兩階段摘要不同；廠商帳戶摘要遮罩帳號", () => {
    const items = buildReviewQueue(allSources());
    const sheets = items.filter((i) => i.kind === "sheet");
    expect(sheets.find((s) => s.id === "s1")?.summary).toContain("待主管審核");
    expect(sheets.find((s) => s.id === "s2")?.summary).toContain("待財務核准");
    const vendor = items.find((i) => i.kind === "vendor_bank");
    expect(vendor?.summary).toContain("****7777");
    expect(vendor?.summary).not.toContain("999988887777");
  });

  it("來源缺席／null（抓取失敗隱藏）不影響其他類", () => {
    const items = buildReviewQueue({ forms: [form()], disbursements: null, late: null });
    expect(items.map((i) => i.kind)).toEqual(["form"]);
    expect(buildReviewQueue({})).toEqual([]);
  });
});

describe("filterReviewQueue / countReviewQueue", () => {
  it("依類型篩選，all 回全部", () => {
    const items = buildReviewQueue(allSources());
    expect(filterReviewQueue(items, "all")).toHaveLength(14);
    expect(filterReviewQueue(items, "sheet")).toHaveLength(2);
    expect(filterReviewQueue(items, "form")[0].title).toContain("病假");
  });
});

describe("validateReviewNote", () => {
  it("表單駁回選填，其餘退回必填，核准不擋", () => {
    const items = buildReviewQueue(allSources());
    const formItem = items.find((i) => i.kind === "form")!;
    const disbItem = items.find((i) => i.kind === "disbursement")!;
    expect(validateReviewNote(formItem, "reject", "")).toBeNull();
    expect(validateReviewNote(disbItem, "reject", "  ")).toContain("必須填原因");
    expect(validateReviewNote(disbItem, "reject", "金額有誤")).toBeNull();
    expect(validateReviewNote(disbItem, "approve", "")).toBeNull();
  });
});

describe("relativeWaiting / previousPeriod", () => {
  const now = new Date("2026-12-27T12:00:00Z");
  it("相對等待時間", () => {
    expect(relativeWaiting("2026-12-27T11:59:30Z", now)).toBe("剛剛");
    expect(relativeWaiting("2026-12-27T11:35:00Z", now)).toBe("等了 25 分鐘");
    expect(relativeWaiting("2026-12-27T09:00:00Z", now)).toBe("等了 3 小時");
    expect(relativeWaiting("2026-12-25T12:00:00Z", now)).toBe("等了 2 天");
    expect(relativeWaiting("2026-10-27T12:00:00Z", now)).toBe("等了 2 個月");
    expect(relativeWaiting(null, now)).toBe("");
    expect(relativeWaiting("not-a-date", now)).toBe("");
    expect(relativeWaiting("2026-12-28T12:00:00Z", now)).toBe("");
  });

  it("上一個月跨年", () => {
    expect(previousPeriod("2026-12")).toBe("2026-11");
    expect(previousPeriod("2026-01")).toBe("2025-12");
    expect(previousPeriod("bad")).toBe("bad");
  });
});
