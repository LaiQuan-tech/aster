/** 獎金待補卡片、送審／核准摘要、專案頁提示、撤銷入帳警告。全部假資料。 */
import { renderToStaticMarkup } from "react-dom/server";
import { act } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { installMiniDom, mount, propsOf } from "@/test-utils/mini-dom";
import { bonusGapHref, bonusGapsSummary, type BonusGap, type BonusGaps } from "@/lib/bonus-api";
import { bonusPaidWarning, type BillingScheduleExt } from "@/lib/projects-ext-api";
import { bonusSetupHint, scrollToProjectHash } from "../../projects/[id]/_sections/bonus-setup";

const h = vi.hoisted(() => ({ gaps: vi.fn(), approvals: vi.fn(), unreceive: vi.fn() }));
vi.mock("next/link", () => ({ default: ({ href, children }: { href: string; children: React.ReactNode }) => <a href={href}>{children}</a> }));
vi.mock("@/lib/bonus-api", async (o) => ({ ...(await o<object>()), getBonusGaps: h.gaps, getMyBonusApprovals: h.approvals }));
vi.mock("@/lib/projects-ext-api", async (o) => ({ ...(await o<object>()), unreceiveBilling: h.unreceive }));
vi.mock("@/components/ess-ui", async (o) => ({
  ...(await o<object>()),
  useToast: () => ({ show() {} }),
  BottomSheet: () => null,
  ConfirmDialog: ({ message }: { message?: string }) => <p>{message}</p>,
}));
installMiniDom();
const { BonusGapsCard, gapsConfirmText } = await import("../_gaps");
const { BonusRunApprovalsSection } = await import("../../../ess/approvals/_components/BonusRunApprovalsSection");

const { BillingsCard } = await import("../../projects/[id]/_sections/BillingsCard");

const gap = (over: Partial<BonusGap> = {}): BonusGap => ({ kind: "no_members", projectId: "p1", code: "T-1", name: "測試案", target: "members", text: "已入帳，但專案沒有成員", ...over });
const data = (over: Partial<BonusGaps> = {}): BonusGaps => ({ quarter: { label: "2026-Q4", start: "2026-10-01", end: "2026-12-31" }, gaps: [], unsettled: [], afterAsOf: [], ...over });
const html = (g: BonusGaps | "error" | null, onCreate?: () => void) => renderToStaticMarkup(<BonusGapsCard gaps={g} onCreate={onCreate} />);

beforeEach(() => {
  h.gaps.mockReset();
  h.approvals.mockReset();
});

describe("待補卡片", () => {
  it("沒有待補只寫資料齊全；讀取失敗不可寫成齊全", () => {
    expect(html(data())).toContain("資料齊全");
    expect(html("error")).toContain("讀取失敗");
    expect(html("error")).not.toContain("資料齊全");
    expect(html(null)).toBe("");
  });

  it("每列有原因與直達連結；超過 10 筆先收起", () => {
    const out = html(data({ gaps: [gap(), gap({ kind: "no_contract", target: "contract" }), gap({ kind: "billing_no_date", target: "stages" }), gap({ kind: "no_rate", target: "rate" })] }));
    for (const s of ["沒有成員", "#project-bonus", "#project-contracts", "#project-stages", "T-1 測試案"]) expect(out).toContain(s);
    const many = html(data({ gaps: Array.from({ length: 12 }, (_, i) => gap({ projectId: `p${i}` })) }));
    expect(many.match(/去處理/g)).toHaveLength(10);
    expect(many).toContain("顯示全部 12 筆");
  });

  it("還沒結算：能做批次的人才有建立按鈕；基準日之後的入帳有筆數", () => {
    const g = data({ unsettled: [{ label: "2026-Q4", asOf: "2026-12-27", receiptCount: 3 }], afterAsOf: [{ runId: "r", label: "2026-Q4", asOf: "2026-10-31", count: 2 }] });
    expect(html(g, () => {})).toContain("建立 2026-Q4 批次");
    expect(html(g)).not.toContain("<button");
    expect(html(g)).toContain("本季還沒結算");
    expect(html(g)).toContain("之後還有 2 筆入帳不會列入比例制");
  });
});

describe("送審／核准摘要", () => {
  it("筆數與分類；沒有待補是空字串；讀取失敗要講", () => {
    const g = data({ gaps: [gap(), gap({ projectId: "p2" }), gap({ kind: "dual_source" })] });
    expect(bonusGapsSummary(g)).toBe("還有 3 筆待補：沒有成員 2、可能重複發 1。");
    expect(gapsConfirmText(data())).toBe("");
    expect(gapsConfirmText("error")).toContain("無法確認");
  });

  it("老闆的簽核頁：卡片顯示摘要，核准鈕照樣能按；沖銷批次不查", async () => {
    const run = (id: string, kind: string) => ({ run: { id, label: id, kind, asOf: "2026-12-27", totals: { overpaidCount: 0, amount: 0 } }, items: [], selfSubmitted: false });
    h.approvals.mockResolvedValue({ canApprove: true, runs: [run("r1", "regular"), run("r2", "reversal")] });
    h.gaps.mockResolvedValue(data({ gaps: [gap()] }));
    const m = await mount(<BonusRunApprovalsSection />);
    await act(async () => {});
    expect(m.text()).toContain("還有 1 筆待補：沒有成員 1。");
    expect(h.gaps.mock.calls).toEqual([["r1"]]);
    expect(m.text()).toContain("核准");
    await m.unmount();
  });
});

describe("專案頁", () => {
  const p = { shareMode: "pool_pct", contractAmount: 1000, bonusRatePct: null, legacyBonusPool: null, profitHidden: false, memberCount: 0, usesBillingBonus: false, rateAlreadyWarned: false };
  it("有合約但沒設比例或沒成員才提示", () => {
    expect(bonusSetupHint(p)).toBe("還沒設獎金比例和成員，設好才會自動結算獎金。");
    expect(bonusSetupHint({ ...p, bonusRatePct: 10 })).toContain("還沒設成員");
    expect(bonusSetupHint({ ...p, memberCount: 1 })).toContain("還沒設獎金比例，");
    expect(bonusSetupHint({ ...p, profitHidden: true })).not.toContain("比例");
    for (const over of [{ contractAmount: null }, { contractAmount: 0 }, { usesBillingBonus: true }, { bonusRatePct: 0, memberCount: 1 }, { rateAlreadyWarned: true, memberCount: 1 }]) expect(bonusSetupHint({ ...p, ...over }), JSON.stringify(over)).toBeNull();
  });

  it("錨點捲動：付款階段看不到時退到請款期程；不認得的錨點不動", () => {
    const seen: string[] = [];
    const doc = (ids: string[]) => ({ getElementById: (id: string) => (ids.includes(id) ? ({ scrollIntoView: () => seen.push(id) } as unknown as HTMLElement) : null) });
    expect(scrollToProjectHash("#project-stages", doc(["project-billings"]))).toBe(true);
    expect(scrollToProjectHash("#project-bonus", doc(["project-bonus"]))).toBe(true);
    expect(scrollToProjectHash("#other", doc(["other"]))).toBe(false);
    expect(seen).toEqual(["project-billings", "project-bonus"]);
    expect(bonusGapHref(gap())).toBe("/admin/projects/p1#project-bonus");
  });

  it("撤銷入帳警告：該期已發／專案已發／不確定才提醒", () => {
    const s = (bonusPaid?: BillingScheduleExt["bonusPaid"]) => ({ bonusPaid });
    expect(bonusPaidWarning(s({ project: false, billingIds: ["ab"] }), "AB")).toContain("這一期的獎金已發，撤銷入帳不會自動追回");
    expect(bonusPaidWarning(s({ project: true, billingIds: [] }), "x")).toContain("這個專案的獎金已發");
    expect(bonusPaidWarning(s(null), "x")).toContain("無法確認");
    expect(bonusPaidWarning(s({ project: false, billingIds: ["ab"] }), "x")).toBeNull();
    expect(bonusPaidWarning(s(), "x")).toBeNull();
  });

  it("按取消入帳：獎金已發先跳警告，按取消就不送出；沒發過不多問", async () => {
    const saved = { id: "b1", installmentNo: 1, kind: "installment", milestone: "簽約", percentage: 100, plannedOn: null, calculatedAmount: 1000, residueApplied: 0, overrideAmount: null, overrideReason: null, effectiveAmount: 1000, billedOn: "2026-10-01", billedAmount: 1000, invoiceNo: "ZZ00000000", invoicedOn: "2026-10-01", receivedOn: "2026-10-10", receivedAmount: 1000, note: null };
    const schedule = (project: boolean) => ({ contract: { total: 1000, base: 1000, changeOrders: 0 }, installments: [saved], summary: { percentageTotal: 100, effectiveTotal: 1000, unallocatedResidue: 0, guildAdvanceTotal: 0, billedTotal: 1000, unbilledTotal: 0, invoicedTotal: 1000, receivedTotal: 1000, unreceivedTotal: 0 }, warnings: [], bonusPaid: { project, billingIds: [] } });
    const confirm = vi.fn(() => false);
    const prompt = vi.fn(() => "登錯");
    Object.assign(window, { confirm, prompt });
    h.unreceive.mockReset().mockResolvedValue(schedule(false));
    const noop = () => {};
    const card = (project: boolean) => (
      <BillingsCard
        {...({ projectId: "p", schedule: schedule(project), draft: [saved], setSchedule: noop, setDraft: noop, setError: noop, load: async () => {}, savingSchedule: false, setSavingSchedule: noop, invoiceFormId: null, setInvoiceFormId: noop, invoiceNo: "", setInvoiceNo: noop, invoicedOn: "", setInvoicedOn: noop, receiveFormId: null, setReceiveFormId: noop, receivedOn: "", setReceivedOn: noop, receivedAmount: "", setReceivedAmount: noop, error: null } as unknown as React.ComponentProps<typeof BillingsCard>)}
      />
    );
    const press = async (m: Awaited<ReturnType<typeof mount>>) => {
      const btn = m.all((n) => n.nodeName === "BUTTON").find((b) => String((propsOf(b) as { onClick?: unknown }).onClick).includes("cancelReceive"))!;
      await act(async () => (propsOf(btn) as { onClick: () => void }).onClick());
    };
    const paid = await mount(card(true));
    await press(paid);
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining("獎金已發"));
    expect([prompt.mock.calls.length, h.unreceive.mock.calls.length]).toEqual([0, 0]);
    confirm.mockReturnValue(true);
    await press(paid);
    expect(h.unreceive).toHaveBeenCalledWith("b1", "登錯");
    await paid.unmount();
    confirm.mockClear();
    const unpaid = await mount(card(false));
    await press(unpaid);
    expect(confirm).not.toHaveBeenCalled();
    expect(h.unreceive).toHaveBeenCalledTimes(2);
    await unpaid.unmount();
  });
});
