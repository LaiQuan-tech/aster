/**
 * 月結發薪頁「需要處理」清單的判斷（2026-12-27）。純函式，不 import React；測試 __tests__/payroll-attention.test.ts。
 *
 * 分兩種：
 *   • attentionGroups：全部由現有資料即時推導（逐人列表、本月與上月薪資單、GET …/run-check），重新整理後仍看得到
 *   • runNotes：剛執行薪資那一次的其他提醒（執行結果才有的資訊），換月份或重新整理就沒了
 * 都只是提示，不擋任何動作。
 */
import type { runPayroll } from "./admin-api";
import { previousPeriod } from "./payroll-adjustments-api";
import { autoInsuredRowText } from "./payroll-insurance";
import { hoursMinutesText } from "./law-setting-check";
import type { PeriodEmployeeRow, PeriodEmployeesResponse, RunBlockReason, RunCheck } from "./payroll-month-api";
import { salarySettingsHref } from "./salary-completeness";
import { sheetFocusHref } from "./sheet-focus";

/** 「需要看一眼」的門檻：實發與上個月差超過 20%，**而且**超過 3,000 元才列。 */
export const REVIEW_DIFF_RATIO = 0.2;
export const REVIEW_DIFF_AMOUNT = 3000;

export interface AttentionItem {
  employeeId: string | null;
  text: string;
  /** 直達連結；null＝在本頁打開這位員工的明細。 */
  href: string | null;
  action: string;
}

export interface AttentionGroup {
  key: "salary" | "skipped" | "rerun" | "beyondCap" | "unapproved" | "uninsured" | "review";
  title: string;
  hint: string;
  items: AttentionItem[];
}

/** 薪資單上這裡用得到的欄位（PostgREST numeric 可能是字串；舊薪資單的 breakdown 可能是空的）。 */
export interface SlipLike {
  employee_id: string;
  status: string;
  gross: string | number | null;
  breakdown?: object | null;
}

const yuan = (n: number) => n.toLocaleString("zh-TW", { maximumFractionDigits: 0 }).replace("-", "−");
const signed = (n: number) => `${n > 0 ? "+" : "−"}${yuan(Math.abs(n))}`;
const num = (v: unknown): number => {
  const x = Number(v ?? 0);
  return Number.isFinite(x) ? x : 0;
};
const breakdownOf = (s: SlipLike) => (s.breakdown ?? {}) as Record<string, unknown>;
const netOf = (s: SlipLike): number => {
  const b = breakdownOf(s);
  return typeof b.net === "number" ? b.net : num(s.gross);
};

/* ------------------------------------------------- 和上個月比 --- */

/** 實發的組成（sign：加項 1、扣項 -1）。合計＝實發，對不起來的差額列「其他」。 */
const NET_PARTS: ReadonlyArray<[field: string, label: string, sign: 1 | -1]> = [
  ["base", "本薪", 1],
  ["overtimePay", "加班費", 1],
  ["nightPay", "夜間加給", 1],
  ["attendanceBonus", "全勤獎金", 1],
  ["allowances", "補貼", 1],
  ["hourlyLeavePay", "給薪假工資", 1],
  ["fixedAllowancesTotal", "固定津貼", 1],
  ["adjustmentEarnings", "補發", 1],
  ["adjustmentNonTaxable", "補發（不課稅）", 1],
  ["expenses", "代墊款", 1],
  ["laborInsurance", "勞保", -1],
  ["healthInsurance", "健保", -1],
  ["pensionVoluntary", "勞退自提", -1],
  ["leaveDeduction", "請假扣款", -1],
  ["lateEarlyDeduction", "遲到早退扣款", -1],
  ["advance", "預支扣回", -1],
  ["adjustmentDeductions", "扣回", -1],
];

export interface NetPartDiff {
  label: string;
  /** 對實發的影響（正＝多領）。 */
  diff: number;
}

/** 兩張薪資單的實發差在哪些項目，影響大的在前。 */
export function netPartDiffs(prev: SlipLike, cur: SlipLike): NetPartDiff[] {
  const p = breakdownOf(prev);
  const c = breakdownOf(cur);
  const parts = NET_PARTS.map(([field, label, sign]) => ({ label, diff: (num(c[field]) - num(p[field])) * sign }));
  const rest = netOf(cur) - netOf(prev) - parts.reduce((sum, x) => sum + x.diff, 0);
  return [...parts, { label: "其他", diff: rest }].filter((x) => Math.abs(x.diff) >= 1).sort((a, b) => Math.abs(b.diff) - Math.abs(a.diff));
}

/** 和上個月差很多：超過 20% 且超過 3,000 元（剛好等於不算；上月實發 0 只看金額）。 */
export function isBigChange(prevNet: number, curNet: number): boolean {
  const diff = Math.abs(curNet - prevNet);
  return diff > REVIEW_DIFF_AMOUNT && diff > Math.abs(prevNet) * REVIEW_DIFF_RATIO;
}

const PARTS_SHOWN = 4;

function changeText(prev: SlipLike, cur: SlipLike): string {
  const parts = netPartDiffs(prev, cur);
  const shown = parts.slice(0, PARTS_SHOWN).map((x) => `${x.label} ${signed(x.diff)}`);
  return `上月 ${yuan(netOf(prev))} → 本月 ${yuan(netOf(cur))}（${signed(netOf(cur) - netOf(prev))}）：${shown.join("、")}${parts.length > PARTS_SHOWN ? " 等" : ""}`;
}

/** 需要看一眼：實發為負、和上月差很多、上月有這月沒有（這個月一張都還沒算時不比）。 */
export function reviewItems(prev: readonly SlipLike[], cur: readonly SlipLike[]): AttentionItem[] {
  const prevOf = new Map(prev.map((s) => [s.employee_id, s]));
  const curIds = new Set(cur.map((s) => s.employee_id));
  const out: AttentionItem[] = [];
  const add = (employeeId: string, text: string) => out.push({ employeeId, text, href: null, action: "看明細" });
  for (const s of cur) {
    const before = prevOf.get(s.employee_id);
    const big = before && isBigChange(netOf(before), netOf(s)) ? changeText(before, s) : null;
    if (netOf(s) < 0) add(s.employee_id, `實發是負的（${signed(netOf(s))}）${big ? `；${big}` : ""}`);
    else if (big) add(s.employee_id, big);
  }
  if (cur.length > 0) for (const s of prev) if (!curIds.has(s.employee_id)) add(s.employee_id, `上月有薪資單（實發 ${yuan(netOf(s))}），這個月沒有`);
  return out;
}

/* ------------------------------------------------- 其他清單 --- */

const BLOCK_TEXT: Record<RunBlockReason, string> = {
  anomalies_unacknowledged: "出勤待確認還沒填說明",
  beyond_cap_sheet_not_approved: "有「超過加班上限另外給付」的紀錄，但月表還沒核准，照算會重複給付",
  sheet_not_approved: "出勤月表還沒核准",
};

function blockText(b: RunCheck["blocked"][number]): string {
  const detail = b.reason === "anomalies_unacknowledged" ? ` ${b.count} 項：${b.messages.join("、")}${b.count > b.messages.length ? " 等" : ""}` : "";
  return `${BLOCK_TEXT[b.reason] ?? "無法計算"}${detail}`;
}

/** 執行薪資會被略過的人。 */
export function skippedItems(check: RunCheck): AttentionItem[] {
  return check.blocked.map((b) => {
    const anomalies = b.reason === "anomalies_unacknowledged";
    return {
      employeeId: b.employeeId,
      text: `${blockText(b)}${b.hasDraft ? "。現有草稿是之前算的，處理完之前不能定案" : ""}`,
      href: sheetFocusHref(b.employeeId, check.period, anomalies ? "anomalies-error" : "approve"),
      action: anomalies ? "填說明" : "看月表",
    };
  });
}

const beyondCapText = (minutes: number) =>
  `加班超過每月上限 ${hoursMinutesText(minutes)}，月表還沒核准；現在定案，之後核准月表會重複給付。請先核准月表、重跑薪資再定案`;

/** 草稿照算、但月表核准前不能定案的人。 */
export function beyondCapItems(check: RunCheck): AttentionItem[] {
  return (check.finalizeBlocked ?? []).map((b) => ({
    employeeId: b.employeeId,
    text: beyondCapText(b.beyondCapMinutes),
    href: sheetFocusHref(b.employeeId, check.period, "approve"),
    action: "看月表",
  }));
}

export function rerunItems(check: RunCheck): AttentionItem[] {
  return check.outdatedDrafts.map((d) => ({ employeeId: d.employeeId, text: d.reason, href: null, action: "去重算" }));
}

/** 在職但沒有薪資設定、或薪資沒填的人。 */
export function salaryGapItems(rows: readonly PeriodEmployeeRow[]): AttentionItem[] {
  return rows.flatMap((r) =>
    r.salaryGap ? [{ employeeId: r.employeeId, text: r.salaryGap.label, href: salarySettingsHref(r.employeeId), action: "填薪資設定" }] : [],
  );
}

/** 月表還沒核准就已經算出草稿的人（照打卡紀錄計算）；已定案的不能重算、不列；會被略過的人在另一張清單，不重複。 */
export function unapprovedItems(rows: readonly PeriodEmployeeRow[], period: string, skippedIds: ReadonlySet<string> = new Set()): AttentionItem[] {
  return rows
    .filter((r) => r.payslip.status === "draft" && r.sheet !== null && !r.sheet.ready && !skippedIds.has(r.employeeId))
    .map((r) => ({
      employeeId: r.employeeId,
      text: "月表還沒核准，薪資先照目前的打卡紀錄算",
      href: sheetFocusHref(r.employeeId, period, "approve"),
      action: "看月表",
    }));
}

/** 薪資單沒算到勞健保的人；申報「不在本公司投保」或公司負擔的不算。舊薪資單沒有記錄依據，不列。 */
export function uninsuredItems(slips: readonly SlipLike[]): AttentionItem[] {
  return slips.flatMap((s) => {
    const b = breakdownOf(s);
    const insured = b.insuredSalary as { laborDays?: number; laborSource?: string; healthSource?: string } | undefined;
    const covered = !!insured && (insured.laborSource !== "not_insured" || insured.healthSource !== "not_insured");
    const text = b.insuredSalaryMissing
      ? "算不出投保薪資，勞保或健保沒有扣"
      : covered && insured?.laborDays === 0
        ? "到職日或離職日不在這個月，勞健保沒有扣"
        : null;
    return text ? [{ employeeId: s.employee_id, text, href: salarySettingsHref(s.employee_id), action: "看薪資設定" }] : [];
  });
}

export interface AttentionInput {
  period: string;
  rows: readonly PeriodEmployeeRow[];
  payslips: readonly SlipLike[];
  /** 上個月薪資單；null＝還沒讀到或讀取失敗（不比）。 */
  previous: readonly SlipLike[] | null;
  /** null＝還沒讀到或讀取失敗。 */
  check: RunCheck | null;
  /** 已鎖定的月份只留「需要看一眼」（其他都已經不能處理）。 */
  locked: boolean;
}

/** 有項目的清單才回傳；全部沒有＝[]（畫面只寫一句「沒有需要處理的項目」）。 */
export function attentionGroups(i: AttentionInput): AttentionGroup[] {
  const review: AttentionGroup = {
    key: "review",
    title: "需要看一眼",
    hint: `和上個月差超過 ${REVIEW_DIFF_RATIO * 100}% 且超過 ${yuan(REVIEW_DIFF_AMOUNT)} 元、實發是負的、或上月有這月沒有。只是提醒，確認沒問題就可以繼續。`,
    items: i.previous ? reviewItems(i.previous, i.payslips) : reviewItems([], i.payslips),
  };
  const groups: AttentionGroup[] = i.locked
    ? [review]
    : [
        { key: "skipped", title: "不會算薪資的人", hint: "執行薪資時會略過他們，其他人照算。處理完再執行一次就會補上。", items: i.check ? skippedItems(i.check) : [] },
        { key: "salary", title: "在職但沒有薪資設定", hint: "薪資算不出來或會是 0。不用發薪的人可以不理會。", items: salaryGapItems(i.rows) },
        { key: "rerun", title: "草稿要重算", hint: "算完之後資料又改過，重算後才能定案。", items: i.check ? rerunItems(i.check) : [] },
        { key: "beyondCap", title: "先核准月表才能定案", hint: "超過加班上限的部分會在核准月表時另外給付，草稿先算進去了。", items: i.check ? beyondCapItems(i.check) : [] },
        { key: "unapproved", title: "月表還沒核准就先算了", hint: "核准月表後請再執行一次薪資。", items: unapprovedItems(i.rows, i.period, new Set([...(i.check?.blocked ?? []), ...(i.check?.finalizeBlocked ?? [])].map((b) => b.employeeId))) },
        { key: "uninsured", title: "沒算到勞健保", hint: "確認是不是真的不用扣。", items: uninsuredItems(i.payslips) },
        review,
      ];
  return groups.filter((g) => g.items.length > 0);
}

/* ------------------------------------------------- 剛執行完的結果 --- */

/** 執行結果裡這裡用得到的欄位；其餘 admin-api 沒宣告的欄位舊 API 可能沒有。 */
export type RunResult = Awaited<ReturnType<typeof runPayroll>>;

/** 執行完的一句話：算了幾位、幾位沒有算（原因在清單裡）。 */
export function runSummaryText(period: string, r: RunResult): string {
  const finalized = r.skippedDetails ? r.skippedDetails.filter((d) => d.reason === "finalized").length : r.skipped.length;
  const others = r.skipped.length - finalized;
  return [
    `${period} 薪資算好了 ${r.generated} 位`,
    finalized > 0 ? `已定案的 ${finalized} 位不重算` : null,
    others > 0 ? `${others} 位沒有算，原因列在下面` : null,
    (r.adjustmentCount ?? 0) > 0 ? `含加減項 ${r.adjustmentCount} 筆` : null,
  ]
    .filter(Boolean)
    .join("；");
}

/** 已經有專屬清單（需要看一眼、沒算到勞健保）的提醒不重複列。 */
const LISTED_WARNINGS = new Set(["negative_net", "insurance_not_covered"]);

/** 剛執行這一次的其他提醒。 */
export function runNotes(r: RunResult, period: string, groups: readonly AttentionGroup[]): AttentionItem[] {
  const listed = (key: AttentionGroup["key"], id: string) => groups.some((g) => g.key === key && g.items.some((i) => i.employeeId === id));
  const salary = (employeeId: string, text: string): AttentionItem => ({ employeeId, text, href: salarySettingsHref(employeeId), action: "看薪資設定" });
  const skippedNotListed = (r.skippedDetails ?? []).filter((d) => d.reason !== "finalized" && !listed("skipped", d.employeeId) && !listed("salary", d.employeeId));
  return [
    ...skippedNotListed.map((d): AttentionItem =>
      d.reason === "hourly_wage_missing"
        ? salary(d.employeeId, "沒有算：薪資設定缺本薪或時薪")
        : { employeeId: d.employeeId, text: `沒有算：${BLOCK_TEXT[d.reason as RunBlockReason] ?? "無法計算"}`, href: sheetFocusHref(d.employeeId, period, "approve"), action: "看月表" },
    ),
    ...(r.warnings ?? [])
      .filter((w) => !LISTED_WARNINGS.has(w.code))
      .map((w): AttentionItem => ({ employeeId: w.employeeId, text: w.message, href: null, action: "看薪資單" })),
    ...(r.missingInsuredSalary ?? []).filter((id) => !listed("uninsured", id)).map((id) => salary(id, "算不出投保薪資，勞保或健保沒有扣")),
    ...(r.missingPensionWage ?? []).map((id) => salary(id, "算不出勞退提繳工資，雇主提撥與自提都是 0，請手填")),
    ...(r.insuredSalaryReview ?? []).map((x) =>
      salary(x.employeeId, `底薪加計入投保的津貼 ${yuan(x.total)}，高於勞保級距 ${x.laborInsuredSalary == null ? "（未設定）" : yuan(x.laborInsuredSalary)}，請確認級距`),
    ),
    ...(r.autoInsuredSalary ?? []).map((x) => salary(x.employeeId, `投保薪資由系統自動對級距：${autoInsuredRowText(x)}`)),
    ...(r.statutoryWarnings ?? []).map((text): AttentionItem => ({ employeeId: null, text, href: null, action: "" })),
  ];
}

/* ------------------------------------------------- 全部定案 --- */

const EXCLUDED_SHOWN = 10;

/** 全體動作送出前的最後一道檢查：手上每張薪資單都必須是這個月的（換月瞬間不可以送到舊月份）。 */
export function payslipsMatchPeriod(period: string, payslips: ReadonlyArray<{ period: string }>): boolean {
  return payslips.every((p) => p.period === period);
}

/** 全體動作（執行薪資、全部定案、批次寄送）能不能按：逐人清單與薪資單都是這個月、而且最近一次讀取成功。 */
export function canRunGroupActions(input: { period: string; dataPeriod: string | null; loadFailed: boolean; payslips: ReadonlyArray<{ period: string }> }): boolean {
  return !input.loadFailed && input.dataPeriod === input.period && payslipsMatchPeriod(input.period, input.payslips);
}

export const PERIOD_MISMATCH_TEXT = "月份剛切換，薪資單還沒讀完，沒有送出。請等畫面更新後再按一次。";

export interface FinalizeAllPlan {
  /** 這次要送出定案的薪資單。 */
  ids: string[];
  /** 這次不定案的人（有草稿，但執行薪資會略過、或草稿要重算）與原因。 */
  excluded: Array<{ employeeId: string; reason: string }>;
  /** 確認視窗文字；沒有任何一張能定案時是說明文字，不用再問。 */
  text: string;
}

/**
 * 全部定案：排除有問題的人，並說明是誰、為什麼。check＝null（沒讀到）就無法先排除：全部送出，由後端逐張擋下
 * （POST /payslips/:id/finalize 用同一套檢查）。
 */
export function finalizeAllPlan(
  period: string,
  payslips: ReadonlyArray<{ id: string; employee_id: string; status: string }>,
  check: RunCheck | null,
  nameOf: (employeeId: string) => string,
): FinalizeAllPlan {
  const drafts = payslips.filter((p) => p.status !== "finalized");
  const reasons = new Map<string, string[]>();
  const add = (id: string, reason: string) => reasons.set(id, [...(reasons.get(id) ?? []), reason]);
  for (const b of check?.blocked ?? []) add(b.employeeId, blockText(b));
  for (const b of check?.finalizeBlocked ?? []) add(b.employeeId, beyondCapText(b.beyondCapMinutes));
  for (const d of check?.outdatedDrafts ?? []) add(d.employeeId, `草稿要重算：${d.reason}`);

  const ids = drafts.filter((p) => !reasons.has(p.employee_id)).map((p) => p.id);
  const excluded = drafts.flatMap((p) => {
    const list = reasons.get(p.employee_id);
    return list ? [{ employeeId: p.employee_id, reason: list.join("；") }] : [];
  });
  const lines = excluded.slice(0, EXCLUDED_SHOWN).map((x) => `・${nameOf(x.employeeId)}：${x.reason}`);
  if (excluded.length > EXCLUDED_SHOWN) lines.push(`…還有 ${excluded.length - EXCLUDED_SHOWN} 位，請看「需要處理」清單`);
  const excludedText = `這次不會定案的 ${excluded.length} 位（維持草稿；處理完、重新執行薪資後再定案）：\n${lines.join("\n")}`;

  if (ids.length === 0) return { ids, excluded, text: `${period} 沒有可以定案的草稿。${excluded.length > 0 ? `\n${excludedText}` : ""}` };
  return {
    ids,
    excluded,
    text: [
      `確定將 ${period} 的 ${ids.length} 張草稿定案？定案後不可再重算。`,
      check ? null : "注意：沒有讀到「哪些人有問題」，無法先排除。有問題的人系統仍會擋下、維持草稿，並列出原因。",
      excluded.length > 0 ? excludedText : null,
    ]
      .filter(Boolean)
      .join("\n\n"),
  };
}

/* ------------------------------------------------- 預設月份 --- */

/** 打開月結頁的預設月份：上個月有月表而且還沒鎖定 → 上個月；其他（含讀不到）→ 當月。 */
export function defaultPayrollPeriod(current: string, previous: Pick<PeriodEmployeesResponse, "period" | "status" | "employees"> | null): string {
  const prev = previousPeriod(current);
  if (!previous || previous.period !== prev || previous.status === "closed") return current;
  return previous.employees.some((e) => e.sheet?.id) ? prev : current;
}

/** 員工明細面板：沒有薪資單時的說明。 */
export function noPayslipText(row: Pick<PeriodEmployeeRow, "employedInPeriod" | "salaryGap" | "payslip">): string {
  if (row.salaryGap?.kind === "none") return "還沒有薪資設定，所以算不出薪資單。要發薪請按上方「修改薪資資料」補上，再執行薪資。";
  if (row.salaryGap) return `薪資設定沒填好（${row.salaryGap.label}），請按上方「修改薪資資料」補上，再執行薪資。`;
  if (row.payslip.required) return "尚未產生薪資單：按「重算此人」或上方「執行薪資（全部）」。";
  return row.employedInPeriod ? "這位沒有薪資設定，算不出薪資單。" : "這位本月不在職，不需要薪資單。";
}
