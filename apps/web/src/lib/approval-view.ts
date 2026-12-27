/**
 * `/admin/approvals?status=…` 簽核合併頁（原「待審核表單」＋「表單紀錄管理」）的純函式：
 * URL status 解析、取資料的 status 參數、簽核者解析與分桶、依 view 篩列、client 端篩選、
 * 統計方塊、CSV 矩陣、各桶可用操作。無 React、無 DOM；vitest 在 `__tests__/approval-view.test.ts`。
 *
 * 狀態機（URL 是唯一真相）：
 *   pending（預設）／in_progress → 都抓 `status=pending` 同一份，再用 `bucketOf` 切桶：
 *     pending_mine ＝ 目前關卡的候選簽核人含我（或解析不到簽核者）；in_progress ＝ 候選都是別人。
 *   approved／rejected → 各抓自己的 status；all → 不帶 status（含 cancelled）。
 * 候選簽核人解析（`currentCandidateIds`；多級簽核起同一關可有多位候選，任一人簽即過）：
 *   `row.current_candidate_emp_ids`（有值）→ `[row.current_approver_emp_id]` →
 *   固定名單模式的 `flowByKind.get(row.kind)?.[row.current_step-1]` → `fallbackHrId` → `[]`。
 *   名單退路只在 `mode === "list"` 才建（`flowByKindOf`）：manager／manager_hr 模式的簽核者由後端依部門主管鏈算，
 *   名單對它們沒有意義，拿來當退路會把別人的單誤判成「待我簽」。
 */
import type { ApprovalFlow, Department, Employee, LeaveRequest, RequestKind, RequestStatus } from "./admin-api";
import type { LeaveSegment } from "./ess-api";
import { localDateKey, fmtHm, fmtMoney, fmtDateTime as fmtMdHm } from "./ess-format";
import { summarizeSegment } from "./ess-notifications";
import { formatLeaveDuration, formatRequestHours } from "./leave-duration";
import { PAYOUT_LABEL, TRIP_SCOPE_LABEL, TRIP_TYPE_LABEL, approvalComments, fixPunchTimingLines, requestNotes, tripTypeText } from "./request-forms";
import { hasWorkdayGap } from "./leave-gaps";
import { isEmployeeActive } from "./employee-status";

/** ISO → 當地 `YYYY-MM-DD HH:mm`（CSV 用；原本直接切 ISO 字串會變成 UTC，與畫面差 8 小時）。 */
function csvLocalDateTime(iso: string): string {
  const day = localDateKey(iso);
  return day ? `${day} ${fmtHm(iso)}` : iso;
}

/* ------------------------------------------------------------- view ----- */

export type ApprovalView = "pending" | "in_progress" | "approved" | "rejected" | "all";

export const APPROVAL_VIEWS: readonly ApprovalView[] = ["pending", "in_progress", "approved", "rejected", "all"];

export const APPROVAL_VIEW_LABEL: Record<ApprovalView, string> = {
  pending: "待簽核",
  in_progress: "簽核中",
  approved: "已核准",
  rejected: "已駁回",
  all: "全部",
};

/** `?status=` 的值 → view；空／未知一律視同 pending。 */
export function parseApprovalView(raw: string | null | undefined): ApprovalView {
  return raw && (APPROVAL_VIEWS as readonly string[]).includes(raw) ? (raw as ApprovalView) : "pending";
}

/** 該 view 打 `GET /requests` 要帶的 status；`undefined`＝不帶（all）。 */
export function statusParamFor(view: ApprovalView): RequestStatus | undefined {
  switch (view) {
    case "pending":
    case "in_progress":
      return "pending";
    case "approved":
      return "approved";
    case "rejected":
      return "rejected";
    case "all":
      return undefined;
  }
}

/** 有批次列（簽核意見＋批次核准／駁回、可勾選）的 view。 */
export function hasBatchRow(view: ApprovalView): boolean {
  return view === "pending" || view === "in_progress";
}

/* ---------------------------------------------------------- labels ----- */

export const KIND_LABEL: Record<RequestKind, string> = {
  leave: "請假",
  ot: "加班",
  fix_punch: "補卡",
  business_trip: "公出/出差",
  petty_cash: "零用金預支",
  wfh: "在家工作",
  vehicle_booking: "公務車預約",
};

/**
 * 表格「類型」chip 文字：請假列帶假別（「請假・病假」，2026-11-17 業主：主管審核畫面要顯示請假類別）。
 * 假別名稱用 API 回的 leave_type_name（租戶假別設定為準，含自訂假別）；沒有名稱 → 只寫「請假」。
 */
export function kindChipLabel(row: Pick<LeaveRequest, "kind" | "leave_type_name">): string {
  const base = KIND_LABEL[row.kind] ?? row.kind;
  const name = row.kind === "leave" ? (row.leave_type_name ?? "").trim() : "";
  return name ? `${base}・${name}` : base;
}

export const KIND_OPTIONS: ReadonlyArray<{ value: RequestKind; label: string }> = [
  { value: "leave", label: "請假" },
  { value: "ot", label: "加班" },
  { value: "fix_punch", label: "補卡" },
  { value: "business_trip", label: "公出/出差" },
  { value: "petty_cash", label: "零用金預支" },
  { value: "wfh", label: "在家工作" },
  { value: "vehicle_booking", label: "公務車預約" },
];

/** 「工號 · 姓名」；沒有工號只顯示姓名。 */
export function employeeLabel(employee: Pick<Employee, "name" | "emp_no">): string {
  return employee.emp_no ? `${employee.emp_no} · ${employee.name}` : employee.name;
}

/* ------------------------------------------------ approver & bucket ----- */

/** kind → 依序簽核者 id 清單（approval_flows.applies_to 含 petty_cash，key 放寬成 string）。 */
export type FlowByKind = ReadonlyMap<string, readonly string[]>;

/** 只有固定名單模式（`mode === "list"`）的流程才進表；manager／manager_hr 的名單不當退路。 */
export function flowByKindOf(flows: readonly ApprovalFlow[]): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const flow of flows) {
    if (flow.mode !== "list") continue;
    map.set(flow.applies_to, flow.approver_emp_ids ?? []);
  }
  return map;
}

/** 找不到簽核者時的退路：第一位 HR／平台管理員（原 form-records 規則）。 */
export function fallbackHrIdOf(employees: readonly Employee[]): string | null {
  return employees.find((e) => e.role === "hr_admin" || e.role === "platform_admin")?.id ?? null;
}

/** `currentCandidateIds`／`resolveApproverId` 只看這幾欄（測試可以只給部分列）。 */
export type ApproverRow = Pick<
  LeaveRequest,
  "kind" | "current_step" | "current_approver_emp_id" | "current_candidate_emp_ids" | "current_approver_names" | "current_step_kind"
>;

/**
 * 目前關卡的候選簽核人（任一人簽即過）：
 *   ① `current_candidate_emp_ids` 有值就用它（去掉空字串）；
 *   ② 沒有 → `[current_approver_emp_id]`；
 *   ③ 再沒有 → 固定名單模式的流程表第 current_step-1 位 → fallbackHrId；
 *   都沒有 → `[]`（畫面顯示「依後端簽核鏈」、分桶視同待我簽）。
 */
export function currentCandidateIds(row: ApproverRow, flowByKind: FlowByKind, fallbackHrId: string | null | undefined): string[] {
  const candidates = (row.current_candidate_emp_ids ?? []).filter((id) => typeof id === "string" && id.length > 0);
  if (candidates.length > 0) return candidates;
  const legacy = row.current_approver_emp_id ?? flowByKind.get(row.kind)?.[row.current_step - 1] ?? fallbackHrId ?? null;
  return legacy ? [legacy] : [];
}

/** 第一位候選（＝後端的 `current_approver_emp_id`）；變更簽核人下拉的預設值用。找不到 → null。 */
export function resolveApproverId(row: ApproverRow, flowByKind: FlowByKind, fallbackHrId: string | null | undefined): string | null {
  return currentCandidateIds(row, flowByKind, fallbackHrId)[0] ?? null;
}

/**
 * 老闆關（後端 step_kind = "fallback"：零用金／出差的最後一關、放款單的老闆關、找不到主管時退回老闆）。
 * 2026-10-27 業主：平台管理員就是老闆——這一關老闆本人或任一在職 platform_admin 都能簽（任一人簽即過），
 * 後端動態判斷（services/approval-steps.ts），候選欄位仍只列老闆。申請人本人不能簽自己單的老闆關。
 */
export const BOSS_STEP_KIND = "fallback";

/** 「目前簽核人」與進度文字的老闆關加註（與 ESS 我的申請一致）。 */
export const BOSS_STEP_NOTE = "（平台管理員（老闆））";

export function isBossStepKind(kind: string | null | undefined): boolean {
  return kind === BOSS_STEP_KIND;
}

/** 「本關可簽：A、B」——老闆關補註「（老闆或平台管理員）」（放款待簽頁，與請假／出差一致）。沒有候選名字 → null（不顯示）。 */
export function stepCandidatesLine(names: readonly string[], stepKind: string | null | undefined): string | null {
  if (names.length === 0) return null;
  return `本關可簽：${names.join("、")}${isBossStepKind(stepKind) ? BOSS_STEP_NOTE : ""}`;
}

/** 後端 403 own_request（不能簽自己的單）的中文；與 ESS 待我簽核（lib/ess-approval-batch）同文案。 */
export const OWN_REQUEST_TEXT = "不能簽核自己的單。";

/** 是不是 own_request：apiFetch 丟的 Error（`.code`／`.body.error`／訊息 `[403] own_request`）或批次逐張結果的錯誤碼字串。 */
export function isOwnRequestError(err: unknown): boolean {
  if (typeof err === "string") return err === "own_request";
  if (err === null || typeof err !== "object") return false;
  const e = err as { code?: unknown; error?: unknown; body?: { error?: unknown } | null; message?: unknown };
  if (e.code === "own_request" || e.error === "own_request" || e.body?.error === "own_request") return true;
  return typeof e.message === "string" && /^(?:\[\d{3}\]\s*)?own_request\b/.test(e.message.trim());
}

export type ApprovalBucket = "pending_mine" | "in_progress" | "approved" | "rejected" | "cancelled";

export interface BucketContext {
  /** 登入者的 employee id；尚未取得時 null（只有解析不到簽核者的單會落到 pending_mine）。 */
  meId: string | null;
  flowByKind: FlowByKind;
  fallbackHrId: string | null;
  /** 登入者是 platform_admin：老闆關（不是自己的單）也算待我簽。省略＝false。 */
  meIsPlatformAdmin?: boolean;
}

export function bucketOf(row: LeaveRequest, ctx: BucketContext): ApprovalBucket {
  switch (row.status) {
    case "approved":
      return "approved";
    case "rejected":
      return "rejected";
    case "cancelled":
      return "cancelled";
    default: {
      const candidates = currentCandidateIds(row, ctx.flowByKind, ctx.fallbackHrId);
      if (candidates.length === 0) return "pending_mine";
      if (ctx.meId !== null && candidates.includes(ctx.meId)) return "pending_mine";
      // 老闆關：platform_admin 也是簽核人（自己的單除外，後端會擋 own_request）。
      if (ctx.meIsPlatformAdmin && isBossStepKind(row.current_step_kind) && ctx.meId !== null && row.employee_id !== ctx.meId) {
        return "pending_mine";
      }
      return "in_progress";
    }
  }
}

export const BUCKET_LABEL: Record<ApprovalBucket, string> = {
  pending_mine: "待簽核",
  in_progress: "簽核中",
  approved: "已核准",
  rejected: "已駁回",
  cancelled: "已取消",
};

/** 依 view 從伺服器回來的列裡挑出要顯示的（pending／in_progress 同一份資料切桶）。 */
export function rowsForView(rows: readonly LeaveRequest[], view: ApprovalView, ctx: BucketContext): LeaveRequest[] {
  switch (view) {
    case "pending":
      return rows.filter((row) => bucketOf(row, ctx) === "pending_mine");
    case "in_progress":
      return rows.filter((row) => bucketOf(row, ctx) === "in_progress");
    case "approved":
      return rows.filter((row) => row.status === "approved");
    case "rejected":
      return rows.filter((row) => row.status === "rejected");
    case "all":
      return [...rows];
  }
}

/** Segmented 標籤要的兩個計數（N＋M＝首頁「待簽核」卡數字）。 */
export function pendingCounts(rows: readonly LeaveRequest[], ctx: BucketContext): { pending_mine: number; in_progress: number } {
  let mine = 0;
  let others = 0;
  for (const row of rows) {
    if (row.status !== "pending") continue;
    if (bucketOf(row, ctx) === "pending_mine") mine += 1;
    else others += 1;
  }
  return { pending_mine: mine, in_progress: others };
}

/** Segmented 的五個選項：「待簽核 N｜簽核中 M｜已核准｜已駁回｜全部」。 */
export function viewOptions(counts: { pending_mine: number; in_progress: number }): { value: ApprovalView; label: string }[] {
  return APPROVAL_VIEWS.map((view) => ({
    value: view,
    label:
      view === "pending"
        ? `${APPROVAL_VIEW_LABEL.pending} ${counts.pending_mine}`
        : view === "in_progress"
          ? `${APPROVAL_VIEW_LABEL.in_progress} ${counts.in_progress}`
          : APPROVAL_VIEW_LABEL[view],
  }));
}

/* ---------------------------------------------------------- lookup ----- */

/** 表格／CSV／關鍵字篩選都要的查表；由 `buildApprovalLookup` 從員工、單位、簽核流程算出。 */
export interface ApprovalLookup {
  flowByKind: FlowByKind;
  fallbackHrId: string | null;
  /** 可被指定為簽核者的人（在職）。 */
  approverCandidates: Employee[];
  /** 員工的單位 id；找不到員工 → undefined。 */
  deptIdOf(employeeId: string): string | null | undefined;
  /** 「工號 · 姓名」；找不到員工 → undefined。 */
  employeeName(employeeId: string): string | undefined;
  /** 單位名；沒單位 →「—」、單位查不到 →「未命名單位」、找不到員工 → undefined。 */
  employeeDept(employeeId: string): string | undefined;
  /** 「第 N 關 · 簽核者」（多位候選用「／」串、HR 覆核關加註）／「第 N 關 · 依後端簽核鏈」；非 pending →「—」。 */
  approverLabel(row: LeaveRequest): string;
}

/** 多位候選姓名的連接符（與後端 `current_approver_name` 相同）。 */
export const CANDIDATE_JOINER = "／";

/**
 * 「目前簽核人」欄：
 *   有 `current_approver_names` → 「第 N 關 · 王小明／李小華」（後端已算好姓名，不必查員工表）；
 *   否則用候選 id 查員工表（查得到的才列，多人一樣用「／」串）；一個都查不到 → 「第 N 關 · 依後端簽核鏈」。
 *   `current_step_kind === "hr"`（manager_hr 模式最後一關）再加註「（HR 覆核）」，與 ESS 我的申請一致。
 */
export function currentApproverLabel(
  row: LeaveRequest,
  employeeName: (employeeId: string) => string | undefined,
  flowByKind: FlowByKind,
  fallbackHrId: string | null,
): string {
  if (row.status !== "pending") return "—";
  const fromApi = (row.current_approver_names ?? []).map((name) => name.trim()).filter(Boolean);
  const names =
    fromApi.length > 0
      ? fromApi
      : currentCandidateIds(row, flowByKind, fallbackHrId)
          .map((id) => employeeName(id))
          .filter((name): name is string => Boolean(name));
  if (names.length === 0) return `第 ${row.current_step} 關 · 依後端簽核鏈`;
  const hrSuffix = row.current_step_kind === "hr" ? "（HR 覆核）" : isBossStepKind(row.current_step_kind) ? BOSS_STEP_NOTE : "";
  return `第 ${row.current_step} 關 · ${names.join(CANDIDATE_JOINER)}${hrSuffix}`;
}

export function buildApprovalLookup(
  employees: readonly Employee[],
  departments: readonly Department[],
  flows: readonly ApprovalFlow[],
): ApprovalLookup {
  const employeeById = new Map<string, Employee>();
  for (const employee of employees) employeeById.set(employee.id, employee);
  const deptName = new Map<string, string>();
  for (const department of departments) deptName.set(department.id, department.name);
  const flowByKind = flowByKindOf(flows);
  const fallbackHrId = fallbackHrIdOf(employees);

  const employeeName = (employeeId: string) => {
    const employee = employeeById.get(employeeId);
    return employee ? employeeLabel(employee) : undefined;
  };
  const employeeDept = (employeeId: string) => {
    const employee = employeeById.get(employeeId);
    if (!employee) return undefined;
    return employee.dept_id ? (deptName.get(employee.dept_id) ?? "未命名單位") : "—";
  };

  return {
    flowByKind,
    fallbackHrId,
    approverCandidates: employees.filter((employee) => isEmployeeActive(employee)),
    deptIdOf: (employeeId) => employeeById.get(employeeId)?.dept_id,
    employeeName,
    employeeDept,
    approverLabel: (row) => currentApproverLabel(row, employeeName, flowByKind, fallbackHrId),
  };
}

/* --------------------------------------------------- client filters ----- */

export interface ClientFilters {
  /** 單位 id；空字串／undefined＝不限。 */
  deptId?: string;
  /** 關鍵字：比對姓名、employee_id、單位、原因／備註／地點／代理人、目前簽核人（不分大小寫）。 */
  keyword?: string;
}

export function applyClientFilters(
  rows: readonly LeaveRequest[],
  filters: ClientFilters,
  lookup: Pick<ApprovalLookup, "deptIdOf" | "employeeName" | "employeeDept" | "approverLabel">,
): LeaveRequest[] {
  const term = (filters.keyword ?? "").trim().toLowerCase();
  const deptId = filters.deptId ?? "";
  return rows.filter((row) => {
    if (deptId && lookup.deptIdOf(row.employee_id) !== deptId) return false;
    if (!term) return true;
    const name = lookup.employeeName(row.employee_id) ?? "";
    const department = lookup.employeeDept(row.employee_id) ?? "";
    const content = [row.reason, row.remark, row.location, row.agent_name, lookup.approverLabel(row)]
      .filter(Boolean)
      .join(" ");
    return (
      name.toLowerCase().includes(term) ||
      row.employee_id.toLowerCase().includes(term) ||
      department.toLowerCase().includes(term) ||
      content.toLowerCase().includes(term)
    );
  });
}

/* ------------------------------------------------------------- CSV ----- */

export const CSV_HEADER: readonly string[] = [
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
  // 2026-10-11 請假時數顯示成天＋時：「時數」維持數字（小時，可加總），這欄放在最後（不改既有欄位順序），
  // 只有請假列填「N 天 N 時」，其他類型留空。
  "時數(天時)",
  // 2026-12-27 補齊員工填的欄位；同樣接在最後，不適用的種類留空。
  "假別",
  "公出/出差",
  "出差範圍",
  "預估花費",
  "預支",
  "遲到原因",
  // 事由與備註都有填才有值；只填備註的單，備註照舊在「原因」欄。
  "備註",
];

/** 補卡單上的遲到原因（一張單多段時用「；」串）；沒有 → 空字串。 */
function lateReasonText(row: Pick<LeaveRequest, "kind" | "segments">): string {
  if (row.kind !== "fix_punch" || !Array.isArray(row.segments)) return "";
  return (row.segments as Array<{ lateReason?: unknown } | null>)
    .map((seg) => (typeof seg?.lateReason === "string" ? seg.lateReason.trim() : ""))
    .filter(Boolean)
    .join("；");
}

/** 表頭＋每列（全部字串，格數與 CSV_HEADER 相同）；狀態欄 pending 依桶顯示待簽核／簽核中；金額欄是純數字，方便加總。 */
export function csvMatrix(
  rows: readonly LeaveRequest[],
  lookup: Pick<ApprovalLookup, "employeeName" | "employeeDept" | "approverLabel">,
  ctx: BucketContext,
): string[][] {
  const body = rows.map((row) => {
    const amounts = requestAmountsOf(row);
    const notes = requestNotes(row);
    return [
      localDateKey(row.created_at) || row.created_at.slice(0, 10),
      lookup.employeeDept(row.employee_id) ?? "—",
      lookup.employeeName(row.employee_id) ?? row.employee_id,
      KIND_LABEL[row.kind],
      csvLocalDateTime(row.start_at),
      csvLocalDateTime(row.end_at),
      row.hours != null ? String(row.hours) : "",
      [row.location, row.agent_name, row.payout ? PAYOUT_LABEL[row.payout] : null].filter(Boolean).join(" / "),
      notes.reason ?? notes.remark ?? "",
      lookup.approverLabel(row),
      `第 ${row.current_step} 關`,
      BUCKET_LABEL[bucketOf(row, ctx)],
      row.kind === "leave" && row.hours != null ? formatLeaveDuration(row.hours) : "",
      row.kind === "leave" ? (row.leave_type_name ?? "") : "",
      row.trip_type ? TRIP_TYPE_LABEL[row.trip_type] : "",
      row.trip_type === "business_trip" && row.trip_scope ? (TRIP_SCOPE_LABEL[row.trip_scope] ?? "") : "",
      amounts.estimatedCost !== null ? String(amounts.estimatedCost) : "",
      amounts.advance !== null ? String(amounts.advance) : "",
      lateReasonText(row),
      notes.reason ? (notes.remark ?? "") : "",
    ];
  });
  return [[...CSV_HEADER], ...body];
}

/** 員工自填的文字若以 = + - @ 等開頭，Excel 會當公式執行 → 前面補 `'`；純數字（含負數）不補，才能加總。 */
const csvSafe = (cell: string) => (/^[=+\-@\t\r]/.test(cell) && !/^-?\d+(\.\d+)?$/.test(cell) ? `'${cell}` : cell);

/** 矩陣 → CSV 文字：每格雙引號包起（內部 `"` 變 `""`）、逗號分隔、`\n` 換列，開頭帶 BOM 讓 Excel 認 UTF-8。 */
export function csvText(matrix: readonly (readonly string[])[]): string {
  const lines = matrix.map((row) => row.map((cell) => `"${csvSafe(cell).replaceAll('"', '""')}"`).join(","));
  return `\uFEFF${lines.join("\n")}`;
}

export function csvFileName(now: Date = new Date()): string {
  return `approvals-${now.toISOString().slice(0, 10)}.csv`;
}

/* --------------------------------------------------------- actions ----- */

export type RowAction = "approve" | "reject" | "change_approver" | "remind" | "proxy_approve" | "delete" | "attachments";

export interface RowActionSpec {
  key: RowAction;
  /** 顯示但不能按（已核准的單「註銷」）。 */
  disabled?: boolean;
}

/** 各桶列上的操作（順序即畫面順序）。 */
export function actionsFor(bucket: ApprovalBucket): RowActionSpec[] {
  switch (bucket) {
    case "pending_mine":
      return [{ key: "approve" }, { key: "reject" }, { key: "change_approver" }, { key: "delete" }, { key: "attachments" }];
    case "in_progress":
      return [{ key: "remind" }, { key: "proxy_approve" }, { key: "change_approver" }, { key: "delete" }, { key: "attachments" }];
    case "approved":
      return [{ key: "delete", disabled: true }, { key: "attachments" }];
    case "rejected":
    case "cancelled":
      return [{ key: "delete" }, { key: "attachments" }];
  }
}

/**
 * 某一列實際顯示的操作（2026-10-27 職責分離）：在 actionsFor(bucket) 之上再收斂——
 *   • 自己的單：拿掉核准／駁回／代理簽核／變更簽核人（後端一律 403 own_request，所有關卡都一樣；
 *     變更簽核人需由其他 HR／平台管理員處理，安全驗收 M1）；
 *   • 老闆關：拿掉「代理簽核」（HR 不能代簽老闆關；老闆與 platform_admin 本來就在「待我簽核」直接簽）——
 *     除非後端標 boss_step_hr_fallback（沒有任何可簽的老闆／平台管理員，安全驗收 L3）；
 *     「變更簽核人」只對老闆本人或在職 platform_admin 顯示（`canActAsBoss`；安全驗收 H1，後端同樣擋）。
 * 純函式。
 */
export function rowActionsFor(
  row: Pick<LeaveRequest, "employee_id" | "current_step_kind"> & { boss_step_hr_fallback?: boolean },
  bucket: ApprovalBucket,
  meId: string | null,
  opts: { canActAsBoss?: boolean } = {},
): RowActionSpec[] {
  const own = meId !== null && row.employee_id === meId;
  const boss = isBossStepKind(row.current_step_kind);
  return actionsFor(bucket).filter((action) => {
    if (own && (action.key === "approve" || action.key === "reject" || action.key === "proxy_approve" || action.key === "change_approver")) return false;
    // 例外：老闆關找不到任何可簽的老闆／平台管理員（後端標 boss_step_hr_fallback）→ HR 可代簽（L3，避免單子永久卡住）。
    if (boss && action.key === "proxy_approve" && !row.boss_step_hr_fallback) return false;
    if (boss && action.key === "change_approver" && !opts.canActAsBoss) return false;
    return true;
  });
}

/* --------------------------------------------------------- content ----- */

/** ISO → `MM/DD HH:mm`；缺席／無效 → null（`new Date(null)` 會變成 1970 年，不能直接印）。 */
function fmtDateTime(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleString("zh-TW", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
}

/** `segments`（API 回的 jsonb，型別是 unknown）→ 逐日請假段；格式不對的略過。 */
function leaveSegmentsOf(value: unknown): LeaveSegment[] {
  if (!Array.isArray(value)) return [];
  const out: LeaveSegment[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== "object") continue;
    const seg = raw as Record<string, unknown>;
    if (typeof seg.date !== "string" || typeof seg.startTime !== "string" || typeof seg.endTime !== "string") continue;
    out.push({ date: seg.date, startTime: seg.startTime, endTime: seg.endTime, hours: Number(seg.hours) || 0 });
  }
  return out;
}

/* ------------------------------------------------ 金額（出差／公出、零用金）----- */

export interface RequestAmounts {
  /** 預估花費（元）；沒填＝null。 */
  estimatedCost: number | null;
  /** 申請預支金額（元）；沒預支（沒帶或 0）＝null。 */
  advance: number | null;
}

/** 金額欄位可能是數字或數字字串（PostgREST 的 numeric 常以字串回，例 "1200.00"）；空、非數字、負數＝null。 */
function moneyOf(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const n = typeof value === "number" ? value : Number(String(value).replace(/,/g, ""));
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * 簽核者要看的金額（2026-10-11：主管與老闆核准時要看得到錢）：**只有出差／公出（business_trip）與零用金（petty_cash）**
 * 才有；其他種類一律 null。API 的 GET /requests 與 /requests/pending-approvals 每列都回 `estimated_cost`、
 * `advance_requested`（REQUEST_COLS）。
 *   • 預估花費：出差的「預估此趟總花費」，或零用金「自行墊付」時要核的金額；沒填＝null（先預支的零用金只有預支金額）。
 *   • 預支：有預支（> 0）才有；沒預支＝自行墊付、回來報銷。
 */
export function requestAmountsOf(row: {
  kind: string;
  estimated_cost?: number | string | null;
  advance_requested?: number | string | null;
}): RequestAmounts {
  if (row.kind !== "business_trip" && row.kind !== "petty_cash") return { estimatedCost: null, advance: null };
  const advance = moneyOf(row.advance_requested);
  return { estimatedCost: moneyOf(row.estimated_cost), advance: advance !== null && advance > 0 ? advance : null };
}

/** API 補在出差／零用金列上的預支標示與代刷車票註記（都可能缺席）。 */
export interface AdvanceNoteRow {
  /** 預支金額低於建議門檻時＝門檻金額。 */
  advance_below_threshold?: number | null;
  company_paid_ticket?: string | null;
}

/** 「預支低於建議門檻 5,000，請看事由」；沒有低於 → null。 */
export function advanceBelowThresholdText(row: AdvanceNoteRow): string | null {
  return row.advance_below_threshold ? `預支低於建議門檻 ${fmtMoney(row.advance_below_threshold)}，請看事由` : null;
}

/** 金額文字行：「預估花費 NT$ 1,200」「預支 NT$ 500」（有才有，順序固定先預估後預支）；沒有金額 → []。 */
export function requestAmountLines(row: Parameters<typeof requestAmountsOf>[0] & AdvanceNoteRow): string[] {
  const { estimatedCost, advance } = requestAmountsOf(row);
  const lines: string[] = [];
  if (estimatedCost !== null) lines.push(`預估花費 ${fmtMoney(estimatedCost)}`);
  if (advance !== null) lines.push(`預支 ${fmtMoney(advance)}`);
  const below = advanceBelowThresholdText(row);
  if (below) lines.push(below);
  if (row.company_paid_ticket) lines.push(`公司已代刷車票：${row.company_paid_ticket}`);
  return lines;
}

/**
 * 「內容」欄（原 approvals `contentLines`）：第一行期間＋時數，之後原因／地點／代理人／類型／金額／給付。
 * 出差／公出與零用金的單在類型之後多兩行金額：「預估花費 NT$ …」、有預支時再加「預支 NT$ …」（見 requestAmountLines）。
 * 結束時間缺席／無效，或與起始同一分鐘（補卡單 startAt = endAt）→ 只顯示起始。
 * 時數：請假寫成天＋時（2026-10-11 業主決定，1 天 ＝ 8 小時，例「（1 天 7 時）」），其他類型（加班、出差…）維持「（N 小時）」。
 * 請假若跨多天、而且各天的時段不一樣（首日從中途開始、末日只請到中途），第二行逐日列出
 * 「逐日：10/13 14:00–18:00 · 4 時、10/14 09:00–18:00 · 1 天、…」，審核者才看得出實際請哪幾小時。
 * 日期不連續（自選日期，例 10/12、10/14、10/20 都整天）也加這一行，第一行的「起 → 迄」看不出空檔。
 */
export function contentLines(row: LeaveRequest): string[] {
  const { reason, remark } = requestNotes(row);
  const start = fmtDateTime(row.start_at) ?? "—";
  const end = fmtDateTime(row.end_at);
  const period = end && end !== start ? `${start} → ${end}` : start;
  // 公務車預約（2026-11-05）：期間不套天／時換算；第二行「車牌 · 車型 · 目的地」，再來用途與乘客數。
  if (row.kind === "vehicle_booking") {
    const lines = [period];
    const vehicle = vehicleBookingSummary(row, { withPeriod: false });
    if (vehicle) lines.push(vehicle);
    if (reason) lines.push(`用途：${reason}`);
    const passengers = row.vehicle_booking?.passengers;
    if (passengers != null && passengers > 0) lines.push(`乘客：${passengers} 人`);
    if (remark) lines.push(`備註：${remark}`);
    return lines;
  }
  const lines = [row.hours != null ? `${period}（${formatRequestHours(row.kind, row.hours)}）` : period];
  if (row.kind === "leave") {
    const segs = leaveSegmentsOf(row.segments);
    const uniform = segs.every((seg) => seg.startTime === segs[0].startTime && seg.endTime === segs[0].endTime);
    // 日期不連續（自選日期，2026-10-12）也逐日列：第一行的「起 → 迄」看不出中間哪幾天沒請。
    if (segs.length > 1 && (!uniform || hasWorkdayGap(segs))) lines.push(`逐日：${segs.map(summarizeSegment).join("、")}`);
  }
  if (row.kind === "fix_punch") lines.push(...fixPunchTimingLines(row));
  if (reason) lines.push(reason);
  if (remark) lines.push(reason ? `備註：${remark}` : remark);
  if (row.location) lines.push(`地點：${row.location}`);
  if (row.agent_name) lines.push(`代理人：${row.agent_name}`);
  const tripType = tripTypeText(row);
  if (tripType) lines.push(`類型：${tripType}`);
  lines.push(...requestAmountLines(row));
  if (row.payout) lines.push(`加班給付：${PAYOUT_LABEL[row.payout]}`);
  return lines;
}

/** 後台簽核列的簽核意見：駁回理由在前，其餘各關意見照關卡順序（與員工「我的申請」同一套文字）；都沒填 → []。 */
export function decisionLines(row: Pick<LeaveRequest, "status" | "steps" | "decision_comment">): string[] {
  const reason = row.status === "rejected" ? (row.decision_comment ?? "").trim() : "";
  return [...(reason ? [`駁回理由：${reason}`] : []), ...approvalComments(row)];
}

/* ------------------------------------------------------ 公務車預約 --- */

/** 「MM/DD HH:mm–HH:mm」（同日）或「MM/DD HH:mm → MM/DD HH:mm」（跨日）；起無效 → "—"。 */
export function vehicleBookingPeriod(startAt: string, endAt: string | null | undefined, tz?: string): string {
  const start = fmtMdHm(startAt, tz);
  if (start === "—") return "—";
  if (!endAt) return start;
  const end = fmtMdHm(endAt, tz);
  if (end === "—" || end === start) return start;
  return end.slice(0, 5) === start.slice(0, 5) ? `${start}–${end.slice(6)}` : `${start} → ${end}`;
}

/**
 * 公務車預約在簽核卡／表格的摘要：「ABC-1234 · 小客車 · 目的地 · 11/05 09:00–12:00」。
 * 車牌／車型來自列上的 `vehicle_booking`（GET /requests enrich，snake_case）；目的地以 vehicle_booking.destination
 * 為準，沒有再用申請單的 location。不是 vehicle_booking、或舊 API 沒帶 vehicle_booking 物件 → 只剩目的地＋時段
 * （連目的地都沒有時仍回時段）。`withPeriod: false` 不附時段（contentLines 第一行已有期間）。
 */
export function vehicleBookingSummary(
  row: Pick<LeaveRequest, "kind" | "start_at" | "end_at" | "location"> & { vehicle_booking?: LeaveRequest["vehicle_booking"] },
  opts: { withPeriod?: boolean; tz?: string } = {},
): string {
  if (row.kind !== "vehicle_booking") return "";
  const vb = row.vehicle_booking ?? null;
  const parts: string[] = [];
  if (vb?.plate_no) parts.push(vb.plate_no);
  if (vb?.model) parts.push(vb.model);
  const destination = (vb?.destination ?? row.location ?? "").trim();
  if (destination) parts.push(destination);
  if (opts.withPeriod !== false) parts.push(vehicleBookingPeriod(row.start_at, row.end_at, opts.tz));
  return parts.join(" · ");
}
