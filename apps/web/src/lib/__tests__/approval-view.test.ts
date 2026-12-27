import { describe, it, expect } from "vitest";
import type { ApprovalFlow, Department, Employee, LeaveRequest } from "../admin-api";
import { fmtHm, localDateKey } from "../ess-format";
import {
  APPROVAL_VIEWS,
  CSV_HEADER,
  KIND_LABEL,
  KIND_OPTIONS,
  actionsFor,
  applyClientFilters,
  bucketOf,
  buildApprovalLookup,
  contentLines,
  csvFileName,
  csvMatrix,
  csvText,
  decisionLines,
  currentApproverLabel,
  currentCandidateIds,
  fallbackHrIdOf,
  flowByKindOf,
  hasBatchRow,
  parseApprovalView,
  pendingCounts,
  resolveApproverId,
  requestAmountLines,
  requestAmountsOf,
  rowsForView,
  statusParamFor,
  vehicleBookingPeriod,
  vehicleBookingSummary,
  viewOptions,
  type BucketContext,
} from "../approval-view";

/* ------------------------------------------------------------ fixtures --- */

const ME = "me000000-0000-0000-0000-000000000000";
const BOSS = "boss0000-0000-0000-0000-000000000000";
const HR2 = "hr200000-0000-0000-0000-000000000000";
const AMY = "amy00000-0000-0000-0000-000000000000";
const BOB = "bob00000-0000-0000-0000-000000000000";

function employee(partial: Partial<Employee> & Pick<Employee, "id" | "name">): Employee {
  return {
    tenant_id: "t",
    user_id: `u-${partial.id}`,
    role: "employee",
    dept_id: null,
    emp_no: null,
    employment_type: "regular",
    hire_date: null,
    terminated_at: null,
    status: "active",
    created_at: "2026-01-01T00:00:00+00:00",
    email: null,
    ...partial,
  };
}

const EMPLOYEES: Employee[] = [
  employee({ id: ME, name: "Kimi", role: "hr_admin", emp_no: "A001" }),
  employee({ id: HR2, name: "二號HR", role: "hr_admin", emp_no: "A002", status: "inactive" }),
  employee({ id: BOSS, name: "老闆", role: "employee", emp_no: "B001", dept_id: "d-mgmt" }),
  employee({ id: AMY, name: "王小美", emp_no: "E010", dept_id: "d-eng" }),
  employee({ id: BOB, name: "陳大寶", dept_id: "d-ghost" }),
];

const DEPARTMENTS: Department[] = [
  {
    id: "d-mgmt",
    tenant_id: "t",
    parent_id: null,
    code: "M",
    name: "管理部",
    manager_emp_id: BOSS,
    manager_name: "老闆",
    manager_emp_no: "B001",
    manager_label: "B001 · 老闆",
    manager_emp_ids: [BOSS],
    managers: [{ id: BOSS, name: "老闆", emp_no: "B001", label: "B001 · 老闆" }],
    created_at: "2026-01-01T00:00:00+00:00",
  },
  {
    id: "d-eng",
    tenant_id: "t",
    parent_id: null,
    code: "E",
    name: "工程部",
    manager_emp_id: null,
    manager_name: null,
    manager_emp_no: null,
    manager_label: null,
    manager_emp_ids: [],
    managers: [],
    created_at: "2026-01-01T00:00:00+00:00",
  },
];

const FLOWS: ApprovalFlow[] = [
  { id: "f1", tenant_id: "t", applies_to: "leave", approver_emp_ids: [BOSS, ME], mode: "list", created_at: "" },
  { id: "f2", tenant_id: "t", applies_to: "ot", approver_emp_ids: [], mode: "manager", created_at: "" },
  // manager_hr：名單裡雖然留著 ME（切模式前勾的），但這個模式的簽核者由後端依部門主管鏈算，名單不能當退路
  { id: "f3", tenant_id: "t", applies_to: "fix_punch", approver_emp_ids: [ME], mode: "manager_hr", created_at: "" },
];

let seq = 0;
function request(partial: Partial<LeaveRequest>): LeaveRequest {
  seq += 1;
  return {
    id: `r${seq}`,
    tenant_id: "t",
    employee_id: AMY,
    kind: "leave",
    leave_type_id: null,
    start_at: "2026-09-18T01:00:00+00:00",
    end_at: "2026-09-18T10:00:00+00:00",
    hours: 8,
    reason: null,
    agent_name: null,
    payout: null,
    trip_type: null,
    location: null,
    remark: null,
    segments: null,
    status: "pending",
    current_step: 1,
    current_approver_emp_id: null,
    created_at: "2026-09-17T08:30:00+00:00",
    ...partial,
  };
}

const LOOKUP = buildApprovalLookup(EMPLOYEES, DEPARTMENTS, FLOWS);
const CTX: BucketContext = { meId: ME, flowByKind: LOOKUP.flowByKind, fallbackHrId: LOOKUP.fallbackHrId };

/** 五桶各一張＋一張明確指給我的。 */
const MINE_EXPLICIT = request({ current_approver_emp_id: ME, kind: "fix_punch", reason: "忘記打卡", employee_id: AMY });
const MINE_BY_FLOW = request({ kind: "leave", current_step: 2, reason: "家中有事", employee_id: BOB });
const OTHERS_EXPLICIT = request({ current_approver_emp_id: BOSS, kind: "fix_punch", employee_id: AMY, reason: "補打下班卡" });
const OTHERS_BY_FLOW = request({ kind: "leave", current_step: 1, employee_id: AMY, agent_name: "代理人阿花" });
const MINE_FALLBACK = request({ kind: "ot", employee_id: BOSS, payout: "pay", location: "台中廠" });
const APPROVED = request({ status: "approved", kind: "business_trip", trip_type: "outing", location: "客戶端", employee_id: BOSS });
const REJECTED = request({ status: "rejected", employee_id: AMY, reason: "重複申請" });
const CANCELLED = request({ status: "cancelled", employee_id: BOB });
const ALL_ROWS = [MINE_EXPLICIT, MINE_BY_FLOW, OTHERS_EXPLICIT, OTHERS_BY_FLOW, MINE_FALLBACK, APPROVED, REJECTED, CANCELLED];
const PENDING_ROWS = ALL_ROWS.filter((r) => r.status === "pending");

/* ---------------------------------------------------------------- view --- */

describe("KIND_LABEL／KIND_OPTIONS 涵蓋六種表單（零用金預支曾漏掉→後台類型欄空白；2026-09-23 加在家工作）", () => {
  it("七種 kind 都有中文標籤，且篩選選項一致（2026-11-05 加公務車預約）", () => {
    const kinds = ["leave", "ot", "fix_punch", "business_trip", "petty_cash", "wfh", "vehicle_booking"] as const;
    for (const k of kinds) expect(KIND_LABEL[k]).toBeTruthy();
    expect(KIND_LABEL.petty_cash).toBe("零用金預支");
    expect(KIND_LABEL.wfh).toBe("在家工作");
    expect(KIND_LABEL.vehicle_booking).toBe("公務車預約");
    expect(KIND_OPTIONS.map((o) => o.value)).toEqual([...kinds]);
  });
});

describe("parseApprovalView／statusParamFor", () => {
  it("五個合法值原樣回；空／null／未知一律 pending", () => {
    for (const view of APPROVAL_VIEWS) expect(parseApprovalView(view)).toBe(view);
    expect(parseApprovalView(null)).toBe("pending");
    expect(parseApprovalView(undefined)).toBe("pending");
    expect(parseApprovalView("")).toBe("pending");
    expect(parseApprovalView("cancelled")).toBe("pending");
    expect(parseApprovalView("PENDING")).toBe("pending");
  });

  it("pending／in_progress 都抓 pending；approved／rejected 各抓自己；all 不帶", () => {
    expect(statusParamFor("pending")).toBe("pending");
    expect(statusParamFor("in_progress")).toBe("pending");
    expect(statusParamFor("approved")).toBe("approved");
    expect(statusParamFor("rejected")).toBe("rejected");
    expect(statusParamFor("all")).toBeUndefined();
  });

  it("批次列只在 pending／in_progress", () => {
    expect(APPROVAL_VIEWS.filter(hasBatchRow)).toEqual(["pending", "in_progress"]);
  });

  it("viewOptions 五個、順序固定、前兩個帶計數", () => {
    const options = viewOptions({ pending_mine: 3, in_progress: 12 });
    expect(options.map((o) => o.value)).toEqual(["pending", "in_progress", "approved", "rejected", "all"]);
    expect(options.map((o) => o.label)).toEqual(["待簽核 3", "簽核中 12", "已核准", "已駁回", "全部"]);
  });
});

/* ------------------------------------------------------------ approver --- */

describe("resolveApproverId 三段退路", () => {
  const flowByKind = flowByKindOf(FLOWS);

  it("① 列上有 current_approver_emp_id 就用它（即使流程表有別人）", () => {
    expect(resolveApproverId({ kind: "leave", current_step: 1, current_approver_emp_id: AMY }, flowByKind, HR2)).toBe(AMY);
  });

  it("② 沒有就看該 kind 流程表第 current_step-1 位", () => {
    expect(resolveApproverId({ kind: "leave", current_step: 1, current_approver_emp_id: null }, flowByKind, HR2)).toBe(BOSS);
    expect(resolveApproverId({ kind: "leave", current_step: 2, current_approver_emp_id: null }, flowByKind, HR2)).toBe(ME);
  });

  it("③ 流程表沒有這個 kind／名單為空／關卡超出 → fallbackHrId；連 fallback 都沒有 → null", () => {
    expect(resolveApproverId({ kind: "ot", current_step: 1, current_approver_emp_id: null }, flowByKind, HR2)).toBe(HR2);
    expect(resolveApproverId({ kind: "fix_punch", current_step: 1, current_approver_emp_id: null }, flowByKind, HR2)).toBe(HR2);
    expect(resolveApproverId({ kind: "leave", current_step: 3, current_approver_emp_id: null }, flowByKind, HR2)).toBe(HR2);
    expect(resolveApproverId({ kind: "fix_punch", current_step: 1, current_approver_emp_id: null }, flowByKind, null)).toBeNull();
    expect(resolveApproverId({ kind: "fix_punch", current_step: 1, current_approver_emp_id: null }, new Map(), undefined)).toBeNull();
  });

  it("fallbackHrIdOf 取第一位 hr_admin／platform_admin；沒有 → null", () => {
    expect(fallbackHrIdOf(EMPLOYEES)).toBe(ME);
    expect(fallbackHrIdOf([employee({ id: "p", name: "平台", role: "platform_admin" })])).toBe("p");
    expect(fallbackHrIdOf([employee({ id: "e", name: "員工" })])).toBeNull();
  });

  it("currentApproverLabel：pending 顯示關卡＋姓名、查不到姓名顯示「依後端簽核鏈」、非 pending 顯示「—」", () => {
    expect(LOOKUP.approverLabel(MINE_EXPLICIT)).toBe("第 1 關 · A001 · Kimi");
    expect(LOOKUP.approverLabel(OTHERS_BY_FLOW)).toBe("第 1 關 · B001 · 老闆");
    expect(LOOKUP.approverLabel(MINE_BY_FLOW)).toBe("第 2 關 · A001 · Kimi");
    const unknownApprover = request({ current_approver_emp_id: "nobody", current_step: 3 });
    expect(currentApproverLabel(unknownApprover, LOOKUP.employeeName, LOOKUP.flowByKind, LOOKUP.fallbackHrId)).toBe(
      "第 3 關 · 依後端簽核鏈",
    );
    expect(LOOKUP.approverLabel(APPROVED)).toBe("—");
    expect(LOOKUP.approverLabel(REJECTED)).toBe("—");
  });
});

/* ----------------------------------------------- 多級簽核：候選簽核人 --- */

describe("currentCandidateIds／bucketOf：同一關多位候選（manager_hr 的 HR 覆核關）", () => {
  const flowByKind = flowByKindOf(FLOWS);
  /** 第 3 關 HR 覆核：候選 ME＋HR2，後端相容欄位 current_approver_emp_id＝第一位 */
  const HR_STEP = request({
    kind: "fix_punch",
    current_step: 3,
    current_approver_emp_id: HR2,
    current_candidate_emp_ids: [HR2, ME],
    current_approver_names: ["二號HR", "Kimi"],
    current_step_kind: "hr",
    employee_id: AMY,
  });

  it("候選含我 → pending_mine（即使 current_approver_emp_id 是別人）", () => {
    expect(currentCandidateIds(HR_STEP, flowByKind, null)).toEqual([HR2, ME]);
    expect(resolveApproverId(HR_STEP, flowByKind, null)).toBe(HR2);
    expect(bucketOf(HR_STEP, CTX)).toBe("pending_mine");
  });

  it("候選不含我 → in_progress；me 尚未載入時也是 in_progress", () => {
    const others = request({ ...HR_STEP, current_candidate_emp_ids: [HR2, BOSS], current_approver_emp_id: HR2 });
    expect(bucketOf(others, CTX)).toBe("in_progress");
    expect(bucketOf(HR_STEP, { ...CTX, meId: null })).toBe("in_progress");
  });

  it("沒有候選欄位（舊 API／空陣列）→ 退回 current_approver_emp_id → 名單 → fallback 三段邏輯", () => {
    expect(currentCandidateIds(request({ current_approver_emp_id: BOSS, current_candidate_emp_ids: [] }), flowByKind, HR2)).toEqual([BOSS]);
    expect(currentCandidateIds(request({ kind: "leave", current_step: 2 }), flowByKind, HR2)).toEqual([ME]);
    expect(currentCandidateIds(request({ kind: "ot" }), flowByKind, HR2)).toEqual([HR2]);
    expect(currentCandidateIds(request({ kind: "ot" }), flowByKind, null)).toEqual([]);
    expect(bucketOf(request({ kind: "ot" }), { ...CTX, flowByKind, fallbackHrId: null })).toBe("pending_mine");
  });

  it("manager_hr（與 manager）模式的名單不當退路：flowByKindOf 只收 list 模式", () => {
    expect([...flowByKind.keys()]).toEqual(["leave"]);
    // fix_punch 是 manager_hr、名單有 ME：沒有候選欄位時不能因為名單就判成待我簽
    const noCandidate = request({ kind: "fix_punch", current_step: 1, employee_id: AMY });
    expect(currentCandidateIds(noCandidate, flowByKind, BOSS)).toEqual([BOSS]);
    expect(bucketOf(noCandidate, { ...CTX, flowByKind, fallbackHrId: BOSS })).toBe("in_progress");
    // 舊行為對照：若把 manager_hr 的名單也收進表，同一張單會被誤判成待我簽
    const legacyMap = new Map<string, string[]>([["fix_punch", [ME]]]);
    expect(bucketOf(noCandidate, { ...CTX, flowByKind: legacyMap, fallbackHrId: BOSS })).toBe("pending_mine");
  });

  it("多人標籤：有 current_approver_names 直接串「／」、HR 覆核關加註；只有候選 id 時查員工表", () => {
    expect(LOOKUP.approverLabel(HR_STEP)).toBe("第 3 關 · 二號HR／Kimi（HR 覆核）");
    const managerStep = request({ ...HR_STEP, current_step: 1, current_step_kind: "manager", current_approver_names: ["老闆"] });
    expect(LOOKUP.approverLabel(managerStep)).toBe("第 1 關 · 老闆");
    const idsOnly = request({ ...HR_STEP, current_approver_names: undefined });
    expect(LOOKUP.approverLabel(idsOnly)).toBe("第 3 關 · A002 · 二號HR／A001 · Kimi（HR 覆核）");
    const unknownIds = request({ ...HR_STEP, current_approver_names: [], current_candidate_emp_ids: ["nobody", "ghost"] });
    expect(LOOKUP.approverLabel(unknownIds)).toBe("第 3 關 · 依後端簽核鏈");
    expect(LOOKUP.approverLabel({ ...HR_STEP, status: "approved" })).toBe("—");
  });

  it("CSV 的「目前簽核人」與「狀態」欄跟著候選走", () => {
    const [, cells] = csvMatrix([HR_STEP], LOOKUP, CTX);
    expect(cells[9]).toBe("第 3 關 · 二號HR／Kimi（HR 覆核）");
    expect(cells[10]).toBe("第 3 關");
    expect(cells[11]).toBe("待簽核");
    const [, othersCells] = csvMatrix([request({ ...HR_STEP, current_candidate_emp_ids: [HR2, BOSS] })], LOOKUP, CTX);
    expect(othersCells[11]).toBe("簽核中");
  });

  it("pendingCounts／rowsForView 用候選分桶：候選含我算待簽核", () => {
    const rows = [HR_STEP, request({ ...HR_STEP, current_candidate_emp_ids: [HR2, BOSS] })];
    expect(pendingCounts(rows, CTX)).toEqual({ pending_mine: 1, in_progress: 1 });
    expect(rowsForView(rows, "pending", CTX).map((r) => r.id)).toEqual([HR_STEP.id]);
  });
});

/* -------------------------------------------------------------- bucket --- */

describe("bucketOf 五桶", () => {
  it("pending：簽核者是我（明確指定／流程表／fallback HR）→ pending_mine；是別人 → in_progress", () => {
    expect(bucketOf(MINE_EXPLICIT, CTX)).toBe("pending_mine");
    expect(bucketOf(MINE_BY_FLOW, CTX)).toBe("pending_mine");
    expect(bucketOf(MINE_FALLBACK, CTX)).toBe("pending_mine");
    expect(bucketOf(OTHERS_EXPLICIT, CTX)).toBe("in_progress");
    expect(bucketOf(OTHERS_BY_FLOW, CTX)).toBe("in_progress");
  });

  it("解析不到簽核者（null）也算 pending_mine；me 尚未載入時只有 null 簽核者落到 pending_mine", () => {
    const noFallback: BucketContext = { meId: ME, flowByKind: new Map(), fallbackHrId: null };
    expect(bucketOf(MINE_FALLBACK, noFallback)).toBe("pending_mine");
    const noMe: BucketContext = { ...CTX, meId: null };
    expect(bucketOf(MINE_EXPLICIT, noMe)).toBe("in_progress");
    expect(bucketOf(MINE_FALLBACK, { ...noFallback, meId: null })).toBe("pending_mine");
  });

  it("approved／rejected／cancelled 直接對應，不看簽核者", () => {
    expect(bucketOf(APPROVED, CTX)).toBe("approved");
    expect(bucketOf(REJECTED, CTX)).toBe("rejected");
    expect(bucketOf(CANCELLED, CTX)).toBe("cancelled");
    expect(bucketOf({ ...APPROVED, current_approver_emp_id: BOSS }, CTX)).toBe("approved");
  });

  it("pendingCounts 只數 pending，N＋M＝pending 總數", () => {
    const counts = pendingCounts(ALL_ROWS, CTX);
    expect(counts).toEqual({ pending_mine: 3, in_progress: 2 });
    expect(counts.pending_mine + counts.in_progress).toBe(PENDING_ROWS.length);
  });
});

describe("rowsForView", () => {
  it("pending／in_progress 從同一份 pending 資料切桶，兩者互斥且聯集＝全部 pending", () => {
    const mine = rowsForView(PENDING_ROWS, "pending", CTX);
    const others = rowsForView(PENDING_ROWS, "in_progress", CTX);
    expect(mine.map((r) => r.id)).toEqual([MINE_EXPLICIT.id, MINE_BY_FLOW.id, MINE_FALLBACK.id]);
    expect(others.map((r) => r.id)).toEqual([OTHERS_EXPLICIT.id, OTHERS_BY_FLOW.id]);
    expect(mine.length + others.length).toBe(PENDING_ROWS.length);
  });

  it("approved／rejected 只留該 status；all 原樣（含 cancelled）且回新陣列", () => {
    expect(rowsForView(ALL_ROWS, "approved", CTX)).toEqual([APPROVED]);
    expect(rowsForView(ALL_ROWS, "rejected", CTX)).toEqual([REJECTED]);
    const all = rowsForView(ALL_ROWS, "all", CTX);
    expect(all).toEqual(ALL_ROWS);
    expect(all).not.toBe(ALL_ROWS);
    expect(all.some((r) => r.status === "cancelled")).toBe(true);
  });
});

/* ------------------------------------------------------- client filters --- */

describe("applyClientFilters（單位＋關鍵字，client 端）", () => {
  it("單位：只留該單位員工的單；找不到員工的單一律排除", () => {
    const eng = applyClientFilters(ALL_ROWS, { deptId: "d-eng" }, LOOKUP);
    expect(eng.every((r) => r.employee_id === AMY)).toBe(true);
    expect(eng).toHaveLength(ALL_ROWS.filter((r) => r.employee_id === AMY).length);
    const ghost = request({ employee_id: "nobody" });
    expect(applyClientFilters([ghost], { deptId: "d-eng" }, LOOKUP)).toEqual([]);
    expect(applyClientFilters([ghost], { deptId: "" }, LOOKUP)).toEqual([ghost]);
  });

  it("關鍵字：姓名、工號、單位名、原因、地點、代理人、目前簽核人都比得到，不分大小寫、前後空白忽略", () => {
    const ids = (rows: LeaveRequest[]) => rows.map((r) => r.id);
    expect(ids(applyClientFilters(ALL_ROWS, { keyword: " 小美 " }, LOOKUP))).toEqual(
      ids(ALL_ROWS.filter((r) => r.employee_id === AMY)),
    );
    expect(ids(applyClientFilters(ALL_ROWS, { keyword: "e010" }, LOOKUP))).toEqual(ids(ALL_ROWS.filter((r) => r.employee_id === AMY)));
    expect(ids(applyClientFilters(ALL_ROWS, { keyword: "管理部" }, LOOKUP))).toEqual(
      ids(ALL_ROWS.filter((r) => r.employee_id === BOSS)),
    );
    expect(ids(applyClientFilters(ALL_ROWS, { keyword: "忘記打卡" }, LOOKUP))).toEqual([MINE_EXPLICIT.id]);
    expect(ids(applyClientFilters(ALL_ROWS, { keyword: "台中廠" }, LOOKUP))).toEqual([MINE_FALLBACK.id]);
    expect(ids(applyClientFilters(ALL_ROWS, { keyword: "阿花" }, LOOKUP))).toEqual([OTHERS_BY_FLOW.id]);
    // 姓名比對也涵蓋沒有工號的員工（陳大寶：申請人 r2／r8）
    expect(ids(applyClientFilters(ALL_ROWS, { keyword: "陳大寶" }, LOOKUP))).toEqual([MINE_BY_FLOW.id, CANCELLED.id]);
    // 目前簽核人「老闆」：OTHERS_EXPLICIT（明確指定）＋ OTHERS_BY_FLOW（流程表第 1 關）
    expect(ids(applyClientFilters(ALL_ROWS, { keyword: "第 1 關 · B001" }, LOOKUP))).toEqual([OTHERS_EXPLICIT.id, OTHERS_BY_FLOW.id]);
    expect(applyClientFilters(ALL_ROWS, { keyword: "找不到的字" }, LOOKUP)).toEqual([]);
  });

  it("兩個條件同時生效；都空就原樣", () => {
    expect(applyClientFilters(ALL_ROWS, { deptId: "d-eng", keyword: "重複申請" }, LOOKUP)).toEqual([REJECTED]);
    expect(applyClientFilters(ALL_ROWS, { deptId: "d-mgmt", keyword: "重複申請" }, LOOKUP)).toEqual([]);
    expect(applyClientFilters(ALL_ROWS, {}, LOOKUP)).toEqual(ALL_ROWS);
  });
});

/* ----------------------------------------------------------------- CSV --- */

describe("csvMatrix／csvText", () => {
  it("既有 13 欄順序不動，2026-12-27 補的 7 欄接在最後；每列格數與表頭相同、全是字串", () => {
    expect(CSV_HEADER).toEqual([
      "申請日期",
      "單位",
      "申請人",
      "表單類型",
      "起日",
      "迄日",
      "時數",
      "地點/代理/給付",
      "原因",
      "目前簽核人",
      "關卡",
      "狀態",
      "時數(天時)",
      "假別",
      "公出/出差",
      "出差範圍",
      "預估花費",
      "預支",
      "遲到原因",
      "備註",
    ]);
    const matrix = csvMatrix(ALL_ROWS, LOOKUP, CTX);
    expect(matrix).toHaveLength(ALL_ROWS.length + 1);
    expect(matrix[0]).toEqual(CSV_HEADER);
    for (const row of matrix) {
      expect(row).toHaveLength(CSV_HEADER.length);
      expect(row.every((cell) => typeof cell === "string")).toBe(true);
    }
  });

  it("「時數」仍是數字（小時，可加總）；「時數(天時)」只有請假列有值，其他類型留空", () => {
    const leave = request({ kind: "leave", hours: 15 });
    const ot = request({ kind: "ot", hours: 3 });
    const trip = request({ kind: "business_trip", hours: 8 });
    const noHoursLeave = request({ kind: "leave", hours: null });
    const [, leaveCells, otCells, tripCells, noHoursCells] = csvMatrix([leave, ot, trip, noHoursLeave].map((r) => ({ ...r, current_approver_emp_id: ME })), LOOKUP, CTX);
    const col = CSV_HEADER.indexOf("時數");
    const dayCol = CSV_HEADER.indexOf("時數(天時)");
    expect([leaveCells[col], leaveCells[dayCol]]).toEqual(["15", "1 天 7 時"]);
    expect([otCells[col], otCells[dayCol]]).toEqual(["3", ""]);
    expect([tripCells[col], tripCells[dayCol]]).toEqual(["8", ""]); // 出差 8 小時不是「1 天」
    expect([noHoursCells[col], noHoursCells[dayCol]]).toEqual(["", ""]);
    // 數字欄加起來還是小時：15 + 3 + 8
    expect([leaveCells, otCells, tripCells].reduce((sum, cells) => sum + Number(cells[col]), 0)).toBe(26);
  });

  it("各欄取值：日期與起迄時間都轉成「當地」時間（不是 UTC 切字串）、時數空值→空字串、地點/代理/給付用「 / 」串、原因退回備註、狀態依桶", () => {
    const local = (iso: string) => `${localDateKey(iso)} ${fmtHm(iso)}`;
    const [, mineExplicit, , , , fallback, approved] = csvMatrix(
      [MINE_EXPLICIT, MINE_BY_FLOW, OTHERS_EXPLICIT, OTHERS_BY_FLOW, MINE_FALLBACK, APPROVED],
      LOOKUP,
      CTX,
    );
    expect(mineExplicit).toEqual([
      localDateKey("2026-09-17T08:30:00+00:00"),
      "工程部",
      "E010 · 王小美",
      "補卡",
      local("2026-09-18T01:00:00+00:00"),
      local("2026-09-18T10:00:00+00:00"),
      "8",
      "",
      "忘記打卡",
      "第 1 關 · A001 · Kimi",
      "第 1 關",
      "待簽核",
      "", // 補卡不是請假，「時數(天時)」留空
      ...Array(7).fill(""),
    ]);
    expect(fallback.slice(1, 4)).toEqual(["管理部", "B001 · 老闆", "加班"]);
    expect(fallback[7]).toBe("台中廠 / 加班費");
    expect(approved[11]).toBe("已核准");
    // 明確釘 Asia/Taipei：UTC 01:00 → 當地 09:00，證明不是 UTC 切字串
    expect(`${localDateKey("2026-09-18T01:00:00+00:00", "Asia/Taipei")} ${fmtHm("2026-09-18T01:00:00+00:00", "Asia/Taipei")}`).toBe("2026-09-18 09:00");
    expect(approved[9]).toBe("—");

    const extra = (r: Partial<LeaveRequest> & Pick<LeaveRequest, "kind">) => csvMatrix([request(r)], LOOKUP, CTX)[1]!.slice(13, 19);
    expect(extra({ kind: "leave", leave_type_name: "病假" })).toEqual(["病假", "", "", "", "", ""]);
    expect(extra({ kind: "business_trip", trip_type: "business_trip", trip_scope: "overseas", estimated_cost: "12000.00", advance_requested: 5000 })).toEqual(["", "出差", "海外", "12000", "5000", ""]);
    expect(extra({ kind: "business_trip", trip_type: "outing", trip_scope: "local", advance_requested: 0 })).toEqual(["", "公出", "", "", "", ""]);
    expect(extra({ kind: "fix_punch", segments: [{ date: "2026-10-12", startTime: "10:30", endTime: "10:30", type: "in", lateReason: "捷運故障" }] })).toEqual(["", "", "", "", "", "捷運故障"]);
    expect(csvMatrix([request({ kind: "ot", payout: "comp_time" })], LOOKUP, CTX)[1]![7]).toBe("補休");

    // 事由（原因欄）＋備註（最後一欄）：都有填兩欄都出、相同只出一次、只填備註照舊在原因欄
    const notes = (r: Partial<LeaveRequest>) => {
      const cells = csvMatrix([request({ kind: "leave", ...r })], LOOKUP, CTX)[1]!;
      return [cells[8], cells[CSV_HEADER.indexOf("備註")]];
    };
    expect(CSV_HEADER.at(-1)).toBe("備註");
    expect(notes({ reason: "回診", remark: "已交接" })).toEqual(["回診", "已交接"]);
    expect(notes({ reason: "回診", remark: " 回診 " })).toEqual(["回診", ""]);
    expect(notes({ reason: "", remark: "已交接" })).toEqual(["已交接", ""]);

    const noHours = request({ hours: null, remark: "只有備註", employee_id: "nobody", current_approver_emp_id: BOSS });
    const [, cells] = csvMatrix([noHours], LOOKUP, CTX);
    expect(cells[1]).toBe("—");
    expect(cells[2]).toBe("nobody");
    expect(cells[6]).toBe("");
    expect(cells[8]).toBe("只有備註");
    expect(cells[11]).toBe("簽核中");
  });

  it("csvText：員工自填文字開頭是 = + - @ 時不可被 Excel 當公式；數字照舊", () => {
    const text = csvText([["=HYPERLINK(1)", "+1", "@SUM(A1)", "-x", "-5", "3.5", "正常"]]);
    expect(text).toBe(`\uFEFF"'=HYPERLINK(1)","'+1","'@SUM(A1)","'-x","-5","3.5","正常"`);
  });

  it("csvText：BOM 開頭、每格雙引號、內部引號加倍、換列用 \\n；檔名 approvals-YYYY-MM-DD.csv", () => {
    const text = csvText([
      ["a", "b"],
      ['說 "引號"', "1,2"],
    ]);
    expect(text.charCodeAt(0)).toBe(0xfeff);
    expect(text.slice(1)).toBe('"a","b"\n"說 ""引號""","1,2"');
    expect(csvFileName(new Date("2026-09-19T15:00:00Z"))).toBe("approvals-2026-09-19.csv");
  });
});

/* ------------------------------------------------------------- actions --- */

describe("actionsFor（各桶列操作）", () => {
  const keys = (bucket: Parameters<typeof actionsFor>[0]) => actionsFor(bucket).map((a) => a.key);

  it("pending_mine：核准／駁回／變更簽核人／註銷／附件", () => {
    expect(keys("pending_mine")).toEqual(["approve", "reject", "change_approver", "delete", "attachments"]);
    expect(actionsFor("pending_mine").every((a) => !a.disabled)).toBe(true);
  });

  it("in_progress：催簽／代理簽核／變更簽核人／註銷／附件（沒有直接核准駁回）", () => {
    expect(keys("in_progress")).toEqual(["remind", "proxy_approve", "change_approver", "delete", "attachments"]);
    expect(keys("in_progress")).not.toContain("approve");
  });

  it("approved：只有附件，註銷顯示但 disabled；rejected／cancelled：註銷＋附件", () => {
    const approved = actionsFor("approved");
    expect(approved.map((a) => a.key)).toEqual(["delete", "attachments"]);
    expect(approved.find((a) => a.key === "delete")?.disabled).toBe(true);
    expect(keys("rejected")).toEqual(["delete", "attachments"]);
    expect(keys("cancelled")).toEqual(["delete", "attachments"]);
    expect(actionsFor("rejected").every((a) => !a.disabled)).toBe(true);
  });

  it("每桶都能看附件", () => {
    for (const bucket of ["pending_mine", "in_progress", "approved", "rejected", "cancelled"] as const) {
      expect(keys(bucket)).toContain("attachments");
    }
  });
});

/* ------------------------------------------------------------- content --- */

describe("contentLines（內容欄）", () => {
  it("第一行期間＋時數，之後依序原因／地點／代理人／類型／給付；原因空則退回備註", () => {
    const row = request({
      hours: 2.5,
      reason: "客戶拜訪",
      location: "新竹",
      agent_name: "王小美",
      trip_type: "business_trip",
      payout: "comp_time",
    });
    const lines = contentLines(row);
    // 請假時數寫成天＋時（2026-10-11 業主決定）
    expect(lines[0]).toMatch(/→ .*（2 時 30 分）$/);
    expect(lines.slice(1)).toEqual(["客戶拜訪", "地點：新竹", "代理人：王小美", "類型：出差", "加班給付：補休"]);
    const remarkOnly = contentLines(request({ hours: null, reason: "", remark: "備註而已", trip_type: "outing", payout: "pay" }));
    expect(remarkOnly[0]).not.toContain("小時");
    expect(remarkOnly.slice(1)).toEqual(["備註而已", "類型：公出", "加班給付：加班費"]);
    expect(contentLines(request({ hours: null }))).toHaveLength(1);
  });

  it("結束時間缺席／無效或與起始相同（補卡單）→ 只顯示起始，不印「→」也不印 1970", () => {
    // 時間文字走 toLocaleString（zh-TW 會印「下午03:00」），用同一支函式算出的「起始」當基準，不寫死格式。
    const startOf = (row: LeaveRequest) => contentLines({ ...row, end_at: "2026-12-31T10:00:00+00:00", hours: null })[0].split(" → ")[0];

    const punch = request({ kind: "fix_punch", hours: null, start_at: "2026-09-17T07:00:00+00:00", end_at: "2026-09-17T07:00:00+00:00" });
    expect(contentLines(punch)[0]).toBe(startOf(punch));
    expect(contentLines(punch)[0]).not.toContain("→");

    const missing = request({ kind: "fix_punch", hours: null, end_at: null as unknown as string });
    expect(contentLines(missing)[0]).toBe(startOf(missing));
    expect(contentLines(missing)[0]).not.toContain("1970");
    expect(contentLines(missing)[0]).not.toContain("undefined");

    const invalid = request({ hours: 2, end_at: "not-a-date" });
    expect(contentLines(invalid)[0]).toBe(`${startOf(invalid)}（2 時）`);

    // 正常起訖仍是「起 → 迄」
    const normal = request({ hours: 8 });
    expect(contentLines(normal)[0]).toContain(" → ");
    expect(contentLines(normal)[0]).toMatch(/（1 天）$/);
  });

  it("只有請假改天＋時：加班、出差、在家工作的時數維持「N 小時」", () => {
    expect(contentLines(request({ kind: "leave", hours: 15 }))[0]).toMatch(/（1 天 7 時）$/);
    for (const kind of ["ot", "business_trip", "wfh", "fix_punch"] as const) {
      expect(contentLines(request({ kind, hours: 8 }))[0], kind).toMatch(/（8 小時）$/);
      expect(contentLines(request({ kind, hours: 3 }))[0], kind).toMatch(/（3 小時）$/);
    }
  });

  it("請假多日、各天時段不一樣（首日從中途開始／末日請到中途）→ 第二行逐日列出時段與時數", () => {
    const row = request({
      hours: 15,
      start_at: "2026-10-13T06:00:00+00:00", // 台北 14:00
      end_at: "2026-10-15T04:00:00+00:00", // 台北 12:00
      reason: "回南部辦事",
      segments: [
        { date: "2026-10-13", startTime: "14:00", endTime: "18:00", hours: 4 },
        { date: "2026-10-14", startTime: "09:00", endTime: "18:00", hours: 8 },
        { date: "2026-10-15", startTime: "09:00", endTime: "12:00", hours: 3 },
      ],
    });
    const lines = contentLines(row);
    expect(lines[0]).toMatch(/→ .*（1 天 7 時）$/);
    expect(lines[1]).toBe("逐日：10/13 14:00–18:00 · 4 時、10/14 09:00–18:00 · 1 天、10/15 09:00–12:00 · 3 時");
    // 原因照舊接在逐日之後
    expect(lines.slice(2)).toEqual(["回南部辦事"]);
  });

  it("不加逐日行：單段（單日指定時數）、多日每天時段相同（整天）、非請假、segments 缺席／格式不對", () => {
    const one = request({ hours: 3, segments: [{ date: "2026-10-13", startTime: "10:00", endTime: "13:00", hours: 3 }] });
    expect(contentLines(one)).toHaveLength(1);
    const whole = request({
      hours: 16,
      segments: [
        { date: "2026-10-13", startTime: "09:00", endTime: "18:00", hours: 8 },
        { date: "2026-10-14", startTime: "09:00", endTime: "18:00", hours: 8 },
      ],
    });
    expect(contentLines(whole)).toHaveLength(1);
    const ot = request({
      kind: "ot",
      segments: [
        { date: "2026-10-13", startTime: "14:00", endTime: "18:00", hours: 4 },
        { date: "2026-10-14", startTime: "09:00", endTime: "12:00", hours: 3 },
      ],
    });
    expect(contentLines(ot)).toHaveLength(1);
    expect(contentLines(request({ segments: null }))).toHaveLength(1);
    expect(contentLines(request({ segments: "garbage" }))).toHaveLength(1);
    // 格式不對的段落略過，不會印出 undefined
    const messy = request({ segments: [{ nope: 1 }, null, { date: "2026-10-13", startTime: "14:00", endTime: "18:00", hours: 4 }] });
    expect(contentLines(messy)).toHaveLength(1);
    expect(contentLines(messy).join("\n")).not.toContain("undefined");
  });
});

/* ------------------------------------------------ 金額（出差／公出、零用金）--- */

describe("requestAmountsOf — 簽核者要看的金額（2026-10-11）", () => {
  it("出差／公出：預估花費＋預支都有；金額可以是數字或 PostgREST 的數字字串", () => {
    expect(requestAmountsOf({ kind: "business_trip", estimated_cost: 12000, advance_requested: 5000 })).toEqual({ estimatedCost: 12000, advance: 5000 });
    expect(requestAmountsOf({ kind: "business_trip", estimated_cost: "12000.00", advance_requested: "5,000.50" })).toEqual({ estimatedCost: 12000, advance: 5000.5 });
  });

  it("零用金：自行墊付只有預估花費（要核的金額）；先預支只有預支金額", () => {
    expect(requestAmountsOf({ kind: "petty_cash", estimated_cost: 800, advance_requested: null })).toEqual({ estimatedCost: 800, advance: null });
    expect(requestAmountsOf({ kind: "petty_cash", estimated_cost: null, advance_requested: 3000 })).toEqual({ estimatedCost: null, advance: 3000 });
  });

  it("沒預支（沒帶、null、0）→ advance null；預估花費 0 照實回 0（員工自己填的）", () => {
    for (const advance_requested of [undefined, null, 0, "0", "0.00", ""]) {
      expect(requestAmountsOf({ kind: "business_trip", estimated_cost: 500, advance_requested }).advance, String(advance_requested)).toBeNull();
    }
    expect(requestAmountsOf({ kind: "business_trip", estimated_cost: 0 }).estimatedCost).toBe(0);
  });

  it("沒填、非數字、負數 → null，不印 NaN／undefined", () => {
    for (const value of [undefined, null, "", "abc", Number.NaN, -5, "-5"]) {
      expect(requestAmountsOf({ kind: "business_trip", estimated_cost: value as never, advance_requested: value as never }), String(value)).toEqual({
        estimatedCost: null,
        advance: null,
      });
    }
  });

  it("其他種類（請假、加班、補卡、在家工作）一律沒有金額——就算資料列殘留了值", () => {
    for (const kind of ["leave", "ot", "fix_punch", "wfh"]) {
      expect(requestAmountsOf({ kind, estimated_cost: 999, advance_requested: 999 }), kind).toEqual({ estimatedCost: null, advance: null });
    }
  });
});

describe("requestAmountLines／contentLines — 後台簽核頁的金額行", () => {
  it("出差：「預估花費 NT$ 12,000」＋有預支再加「預支 NT$ 5,000」，接在類型之後、給付之前", () => {
    const lines = contentLines(
      request({ kind: "business_trip", hours: null, reason: "台中客戶會議", location: "台中", trip_type: "business_trip", estimated_cost: 12000, advance_requested: 5000 }),
    );
    expect(lines.slice(1)).toEqual(["台中客戶會議", "地點：台中", "類型：出差", "預估花費 NT$ 12,000", "預支 NT$ 5,000"]);
  });

  it("沒預支只有預估花費；數字字串與小數也格式化（NT$ 1,200.5）", () => {
    expect(requestAmountLines({ kind: "business_trip", estimated_cost: "1200.50", advance_requested: null })).toEqual(["預估花費 NT$ 1,200.5"]);
    expect(requestAmountLines({ kind: "petty_cash", estimated_cost: 800 })).toEqual(["預估花費 NT$ 800"]);
  });

  it("零用金先預支只有「預支 NT$ …」", () => {
    const lines = contentLines(request({ kind: "petty_cash", hours: null, reason: "採買活動物資", advance_requested: 3000 }));
    expect(lines.slice(1)).toEqual(["採買活動物資", "預支 NT$ 3,000"]);
  });

  it("沒有金額的單、其他種類：行數與以前完全一樣（沒有多出任何金額行）", () => {
    expect(contentLines(request({ kind: "business_trip", hours: null }))).toHaveLength(1);
    expect(contentLines(request({ kind: "petty_cash", hours: null, reason: "文具" }))).toHaveLength(2);
    expect(contentLines(request({ kind: "leave", hours: 8, estimated_cost: 999, advance_requested: 999 }))).toHaveLength(1);
    expect(contentLines(request({ kind: "ot", hours: 2, estimated_cost: 999, advance_requested: 999 }))).toHaveLength(1);
    expect(requestAmountLines({ kind: "wfh", estimated_cost: 5 })).toEqual([]);
  });
});

/* ------------------------------------------- 老闆關（平台管理員也能簽）--- */

describe("老闆關（step_kind=fallback）：platform_admin 也是簽核人（2026-10-27）", () => {
  /** 第 2 關老闆關：候選只有老闆，申請人是 AMY。 */
  const BOSS_STEP = request({
    kind: "petty_cash",
    current_step: 2,
    current_approver_emp_id: BOSS,
    current_candidate_emp_ids: [BOSS],
    current_approver_names: ["老闆"],
    current_step_kind: "fallback",
    employee_id: AMY,
  });

  it("我是 platform_admin → 別人的老闆關歸「待簽核」；不是 platform_admin → 照舊「簽核中」", () => {
    expect(bucketOf(BOSS_STEP, { ...CTX, meIsPlatformAdmin: true })).toBe("pending_mine");
    expect(bucketOf(BOSS_STEP, CTX)).toBe("in_progress");
    expect(bucketOf(BOSS_STEP, { ...CTX, meIsPlatformAdmin: false })).toBe("in_progress");
  });

  it("自己的單不算待我簽；非老闆關不受影響；me 尚未載入也不算", () => {
    expect(bucketOf(request({ ...BOSS_STEP, employee_id: ME }), { ...CTX, meIsPlatformAdmin: true })).toBe("in_progress");
    expect(bucketOf(request({ ...BOSS_STEP, current_step_kind: "manager" }), { ...CTX, meIsPlatformAdmin: true })).toBe("in_progress");
    expect(bucketOf(BOSS_STEP, { ...CTX, meId: null, meIsPlatformAdmin: true })).toBe("in_progress");
  });

  it("「目前簽核人」加註（平台管理員（老闆））", () => {
    expect(LOOKUP.approverLabel(BOSS_STEP)).toBe("第 2 關 · 老闆（平台管理員（老闆））");
  });
});

describe("公務車預約（2026-11-05）：vehicleBookingSummary／contentLines", () => {
  const TZ_ROW = {
    kind: "vehicle_booking" as const,
    start_at: "2026-11-05T01:00:00.000Z",
    end_at: "2026-11-05T04:00:00.000Z",
    location: "客戶端（範例）",
    vehicle_booking: {
      id: "b1",
      vehicle_id: "v1",
      plate_no: "TEST-001",
      model: "小客車",
      destination: "測試目的地",
      passengers: 2,
      status: "pending" as const,
    },
  };
  const s = fmtHm(TZ_ROW.start_at);
  const e = fmtHm(TZ_ROW.end_at);

  it("車牌 · 車型 · 目的地（vehicle_booking.destination 優先）· 同日時段", () => {
    const text = vehicleBookingSummary(TZ_ROW);
    expect(text.startsWith("TEST-001 · 小客車 · 測試目的地 · ")).toBe(true);
    expect(text.endsWith(`${s}–${e}`)).toBe(true);
    expect(vehicleBookingSummary(TZ_ROW, { withPeriod: false })).toBe("TEST-001 · 小客車 · 測試目的地");
  });

  it("沒有 vehicle_booking 物件（舊 API）退回 location；非 vehicle_booking → 空字串", () => {
    expect(vehicleBookingSummary({ ...TZ_ROW, vehicle_booking: null }, { withPeriod: false })).toBe("客戶端（範例）");
    expect(vehicleBookingSummary({ ...TZ_ROW, kind: "leave" })).toBe("");
  });

  it("vehicleBookingPeriod：跨日用 →；無效 → —", () => {
    expect(vehicleBookingPeriod("2026-11-05T01:00:00Z", "2026-11-07T01:00:00Z")).toContain(" → ");
    expect(vehicleBookingPeriod("bad", null)).toBe("—");
  });

  it("contentLines：期間不套天／時換算；第二行車輛摘要、用途、乘客", () => {
    const row = {
      ...TZ_ROW,
      id: "r1",
      tenant_id: "t",
      employee_id: "e",
      leave_type_id: null,
      hours: 3,
      reason: "拜訪客戶",
      agent_name: null,
      payout: null,
      trip_type: null,
      remark: null,
      segments: null,
      status: "pending",
      current_step: 1,
      current_approver_emp_id: null,
      created_at: "2026-11-01T00:00:00Z",
    } as unknown as LeaveRequest;
    const lines = contentLines(row);
    expect(lines[0]).not.toContain("小時");
    expect(lines[0]).not.toContain("天");
    expect(lines[1]).toBe("TEST-001 · 小客車 · 測試目的地");
    expect(lines).toContain("用途：拜訪客戶");
    expect(lines).toContain("乘客：2 人");
  });
});

describe("後台簽核列：公出／出差與簽核意見", () => {
  const step = (n: number, decision: string, comment: string | null) => ({
    step_order: n, approver_emp_id: `s${n}`, approver_name: `簽核人${n}`, candidate_emp_ids: [], candidate_names: [], kind: "manager", decision, comment, acted_at: null,
  });
  it("內容寫出公出、出差與範圍；舊單沒範圍只寫出差", () => {
    const type = (r: Partial<LeaveRequest>) => contentLines(request({ kind: "business_trip", ...r })).filter((l) => l.startsWith("類型："));
    expect(type({ trip_type: "outing" })).toEqual(["類型：公出"]);
    expect(type({ trip_type: "business_trip", trip_scope: "domestic_intercity" })).toEqual(["類型：出差（跨縣市）"]);
    expect(type({ trip_type: "business_trip", trip_scope: null })).toEqual(["類型：出差"]);
    expect(type({ trip_type: null })).toEqual([]);
  });
  it("事由與備註都有填 → 兩行都列；內容相同只列一次；公務車一樣", () => {
    const lines = (r: Partial<LeaveRequest>) => contentLines(request({ kind: "leave", ...r })).filter((l) => /回診|交接/.test(l));
    expect(lines({ reason: "回診", remark: "已交接" })).toEqual(["回診", "備註：已交接"]);
    expect(lines({ reason: "回診", remark: "回診 " })).toEqual(["回診"]);
    expect(lines({ reason: " ", remark: "已交接" })).toEqual(["已交接"]);
    expect(lines({ kind: "vehicle_booking", reason: "回診", remark: "已交接" })).toEqual(["用途：回診", "備註：已交接"]);
    expect(lines({ kind: "vehicle_booking", reason: "回診", remark: "回診" })).toEqual(["用途：回診"]);
  });
  it("各關意見與駁回理由都列、理由只出現一次；都沒填或舊 API 沒帶 → 不列", () => {
    expect(decisionLines(request({ kind: "leave", status: "rejected", decision_comment: "人手不足", steps: [step(1, "approved", "請交接"), step(2, "rejected", "人手不足")] }))).toEqual([
      "駁回理由：人手不足",
      "第 1 關・簽核人1 已核准：請交接",
    ]);
    expect(decisionLines(request({ kind: "leave", status: "approved", decision_comment: "同意", steps: [step(1, "approved", "同意")] }))).toEqual(["簽核人1 已核准：同意"]);
    expect(decisionLines(request({ kind: "leave", steps: [step(1, "pending", null)] }))).toEqual([]);
    expect(decisionLines(request({ kind: "leave" }))).toEqual([]);
  });
});
