import { describe, expect, it } from "vitest";
import { advanceBelowThresholdText, requestAmountLines } from "../approval-view";
import { buildDraftBody, defaultCompanyId, draftProgressText, draftRejectReason, EMPTY_DRAFT_FORM, type HandlerDraft } from "../disbursement-drafts";
import { buildMyNhiDependentBody } from "../my-nhi-dependents";
import { overtimeReasonRequired, type OvertimeCap } from "../overtime-api";
import { DIRECT_OUT_LABEL, needsMissingInFix, precheckForcedPunch, punchCardActions, summarizePunches } from "../punch-state";
import { buildCreateBody } from "../request-forms";
import { advancedFilledCount, buildSalaryPutBody, premiumOverrideError, salaryFormFromStructure } from "../salary-form";

const IDLE = { loading: false, loadFailed: false, punching: false, locked: false };
const OUT = { id: "p1", type: "out", punch_at: "2026-12-27T10:00:00.000Z" };
const IN = { id: "p0", type: "in", punch_at: "2026-12-27T01:00:00.000Z" };

describe("I-12 早上忘了打卡", () => {
  it("今天沒有任何卡 → 主按鈕仍是上班打卡，另有可按的「直接打下班卡」", () => {
    const actions = punchCardActions(summarizePunches([]), IDLE);
    expect(actions.map((a) => [a.key, a.force, a.disabled])).toEqual([["next", null, false], ["direct_out", "out", false]]);
    expect(actions[1].label).toBe(DIRECT_OUT_LABEL);
  });
  it("已有上班卡 → 不出現；打完下班但沒有上班卡 → 提示補上班卡", () => {
    expect(punchCardActions(summarizePunches([IN]), IDLE).some((a) => a.key === "direct_out")).toBe(false);
    expect(needsMissingInFix(summarizePunches([OUT]))).toBe(true);
    expect(needsMissingInFix(summarizePunches([IN, OUT]))).toBe(false);
    expect(needsMissingInFix(summarizePunches([]))).toBe(false);
  });
  it("別台裝置剛打過上班卡 → 強制送下班也照送（下一步就是下班）；已下班則中止", () => {
    expect(precheckForcedPunch("out", [IN])).toEqual({ send: true, type: "out" });
    expect(precheckForcedPunch("out", [IN, OUT]).send).toBe(false);
  });
});

describe("I-12 超過月上限要填原因", () => {
  const cap = { capMinutes: 2400, approvedRequestMinutes: 2100, pendingRequestMinutes: 120 } as OvertimeCap;
  it("已核准＋待簽＋本張 > 40 小時才必填；剛好等於不用", () => {
    expect(overtimeReasonRequired(cap, 3)).toBe(false);
    expect(overtimeReasonRequired(cap, 3.5)).toBe(true);
    expect(overtimeReasonRequired(null, 10)).toBe(false);
  });
});

describe("I-13 代廠商請款表單", () => {
  it("沒選期款／沒勾已收到 → 擋；送出的 body 只帶需要的欄位", () => {
    const f = { ...EMPTY_DRAFT_FORM, companyId: "c1" };
    expect(buildDraftBody(f)).toMatchObject({ ok: false });
    expect(buildDraftBody({ ...f, paymentId: "p1" })).toMatchObject({ ok: false, error: expect.stringContaining("已確認收到") });
    expect(buildDraftBody({ ...f, paymentId: "p1", received: true, invoiceNo: " ZZ00000001 " })).toEqual({
      ok: true,
      body: { payingCompanyId: "c1", subcontractPaymentId: "p1", hasInvoice: true, invoiceNo: "ZZ00000001", received: true },
    });
  });
  it("付款公司自動帶：指定 → 自己的公司 → 只有一家", () => {
    const list = [{ id: "a" }, { id: "b" }];
    expect(defaultCompanyId(list, null, "b")).toBe("b");
    expect(defaultCompanyId(list, "不存在")).toBe("");
    expect(defaultCompanyId([{ id: "a" }])).toBe("a");
  });
  it("進度寫出現在等誰；退回帶原因", () => {
    const base = { approvalRound: 1, currentStep: 2, paidOn: null } as unknown as HandlerDraft;
    const step = (stepOrder: number, decision: string, extra = {}) => ({ stepOrder, round: 1, decision, candidateNames: ["測試會計"], comment: null, actedByName: null, ...extra });
    expect(draftProgressText({ ...base, status: "pending_approval", approvalSteps: [step(1, "approved"), step(2, "pending")] } as HandlerDraft)).toBe("等 測試會計 簽核");
    const back = { ...base, status: "draft", approvalSteps: [step(1, "rejected", { comment: "金額不對" })] } as HandlerDraft;
    expect([draftRejectReason(back), draftProgressText(back)]).toEqual(["金額不對", "已退回：金額不對"]);
  });
});

describe("I-14 小欄位", () => {
  it("眷屬備註：有填才送、去空白", () => {
    const draft = { name: "測試眷屬", relationship: "", idNumber: "", enrolledFrom: "", enrolledTo: "" };
    expect(buildMyNhiDependentBody({ ...draft, note: "  " })).toMatchObject({ ok: true, body: expect.not.objectContaining({ note: expect.anything() }) });
    expect(buildMyNhiDependentBody({ ...draft, note: " 備註 " })).toMatchObject({ body: { note: "備註" } });
  });
  it("手填勞健保：有填要有原因、只收整數；沒改不送；清空送 null", () => {
    expect(premiumOverrideError({ labor: "", health: "", reason: "" })).toBeNull();
    expect(premiumOverrideError({ labor: "900", health: "", reason: " " })).toContain("原因");
    expect(premiumOverrideError({ labor: "-1", health: "", reason: "x" })).toContain("0 以上");
    const form = salaryFormFromStructure({ method: "monthly", base_salary: "42000", labor_premium_override: "900.00", premium_override_reason: "依繳款單" });
    expect(form).toMatchObject({ laborPremium: "900", healthPremium: "", premiumReason: "依繳款單" });
    expect(advancedFilledCount(form)).toBe(1);
    const loaded = { wage: null, pension: { wage: "", newSystem: true }, insured: { labor: "", health: "" }, premium: { labor: "900", health: "", reason: "依繳款單" } };
    expect(buildSalaryPutBody(form, loaded)).not.toHaveProperty("premiumOverride");
    expect(buildSalaryPutBody({ ...form, laborPremium: "" }, loaded).premiumOverride).toEqual({ labor: null, health: null, reason: null });
    expect(buildSalaryPutBody({ ...form, healthPremium: "0" }, loaded).premiumOverride).toEqual({ labor: 900, health: 0, reason: "依繳款單" });
  });
  it("簽核：預支低於門檻、公司代刷車票都寫在金額下面", () => {
    const row = { kind: "business_trip", advance_requested: "3000", estimated_cost: null, advance_below_threshold: 5000, company_paid_ticket: "高鐵台北－台中" };
    const lines = requestAmountLines(row as never).join("\n");
    expect(lines).toContain("低於建議門檻");
    expect(lines).toContain("公司已代刷車票：高鐵台北－台中");
    expect(advanceBelowThresholdText({ advance_below_threshold: null })).toBeNull();
  });
  it("出差單：代刷車票有填才送", () => {
    const form = { tripType: "outing", date: "2027-06-03", startTime: "09:00", endTime: "12:00", startDate: "", endDate: "", tripScope: "local", location: "台中", estimatedCost: "", advanceWanted: false, advanceRequested: "", reason: "" } as const;
    expect(buildCreateBody("business_trip", form as never)).not.toHaveProperty("companyPaidTicket");
    expect(buildCreateBody("business_trip", { ...form, companyPaidTicket: " 高鐵 " } as never)).toMatchObject({ companyPaidTicket: "高鐵" });
  });
});
