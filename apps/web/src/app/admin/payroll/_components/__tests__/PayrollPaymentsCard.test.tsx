/** 確認發薪卡（發薪日／匯款現金／自動寄薪資條／作廢／降級）與批次列印。全部假資料、不連網。 */
import { act } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { installMiniDom, mount, propsOf, type Mounted } from "@/test-utils/mini-dom";
import { confirmResultText, defaultSendEmail, type PayrollPaymentPerson, type PeriodPayments } from "@/lib/payroll-payments-api";
import { payslipsPrintHtml, type PayslipRow } from "../payslip-bits";

const h = vi.hoisted(() => ({ get: vi.fn(), confirmPay: vi.fn(), voidPay: vi.fn(), annual: vi.fn(), settings: vi.fn(), resend: vi.fn() }));
vi.mock("@/lib/payroll-payments-api", async (o) => ({ ...(await o<object>()), getPeriodPayments: h.get, confirmPayments: h.confirmPay, voidPayment: h.voidPay, getAnnualPayments: h.annual }));
vi.mock("@/lib/admin-api", async (o) => ({ ...(await o<object>()), saveTenantSettings: h.settings }));
vi.mock("@/lib/cash-payouts-api", async (o) => ({ ...(await o<object>()), sendPayslipsBatch: h.resend }));
vi.mock("@/lib/ess-state", async (o) => ({ ...(await o<object>()), invalidateBranding: () => {} }));
vi.mock("@/lib/ess-format", async (o) => ({ ...(await o<object>()), todayKey: () => "2026-12-05" }));
vi.mock("@/components/CompanySwitcher", () => ({ WholeGroupNote: () => null }));
vi.mock("@/components/StickyTableScroll", () => ({ StickyTableScroll: ({ children }: { children: React.ReactNode }) => <div>{children}</div> }));
installMiniDom();
const { PayrollPaymentsCard } = await import("../PayrollPaymentsCard");

const person = (over: Partial<PayrollPaymentPerson> = {}): PayrollPaymentPerson => ({ employeeId: "e1", name: "測試甲", empNo: "T1", payslipId: "s1", finalized: true, net: 30000, paid: 0, remaining: 30000, emailed: false, defaultMethod: "transfer", payments: [], ...over });
const data = (over: Partial<PeriodPayments> = {}): PeriodPayments => ({ available: true, period: "2026-11", autoEmail: true, mailConfigured: true, employees: [person()], ...over });
const show = async () => {
  const m = await mount(<PayrollPaymentsCard period="2026-11" ready refreshKey={0} payslips={[]} empName={(id) => id} onChanged={() => {}} />);
  await act(async () => {});
  return m;
};
const button = (m: Mounted, text: string) => m.all((n) => n.nodeName.toLowerCase() === "button").find((b) => b.textContent?.includes(text))!;
const click = (m: Mounted, text: string) => act(async () => { propsOf(button(m, text)).onClick!(); });

beforeEach(() => {
  for (const f of Object.values(h)) f.mockReset();
  h.confirmPay.mockResolvedValue({ recorded: 1, skipped: [], email: { status: "sent", sent: 1, skipped: [] } });
  vi.stubGlobal("confirm", () => true);
});

describe("確認發薪", () => {
  it("預設勾已定案未付清的人，送出發薪日、方式、金額與寄信", async () => {
    h.get.mockResolvedValue(data({ employees: [person(), person({ employeeId: "e2", name: "測試乙", defaultMethod: "cash", net: 20000, remaining: 5000 }), person({ employeeId: "e3", name: "測試丙", finalized: false }), person({ employeeId: "e4", name: "測試丁", paid: 30000, remaining: 0 })] }));
    const m = await show();
    expect(m.text()).toContain("確認已發薪（2 人）");
    await click(m, "確認已發薪");
    expect(h.confirmPay).toHaveBeenCalledWith({ period: "2026-11", paidOn: "2026-12-05", sendEmail: true, entries: [{ employeeId: "e1", method: "transfer", amount: 30000 }, { employeeId: "e2", method: "cash", amount: 5000 }] });
    expect(m.text()).toContain("已記錄 1 筆發薪；已寄出薪資條 1 封。");
    await m.unmount();
  });

  it("自動寄送關掉時預設不寄；開關存進租戶設定", async () => {
    h.get.mockResolvedValue(data({ autoEmail: false }));
    h.settings.mockResolvedValue({});
    const m = await show();
    await click(m, "確認已發薪");
    expect(h.confirmPay.mock.calls[0]![0].sendEmail).toBe(false);
    const toggle = m.all((n) => n.nodeName.toLowerCase() === "input").find((i) => propsOf(i).type as unknown as string === "checkbox")!;
    await act(async () => { propsOf(toggle).onChange!({ target: { checked: true } }); });
    expect(h.settings).toHaveBeenCalledWith({ features: { payroll: { autoEmailPayslips: true } } });
    await m.unmount();
  });

  it("取消確認就不送；補寄只寄還沒寄的", async () => {
    h.get.mockResolvedValue(data());
    h.resend.mockResolvedValue({ sent: 1, skipped: [] });
    const m = await show();
    vi.stubGlobal("confirm", () => false);
    await click(m, "確認已發薪");
    expect(h.confirmPay).not.toHaveBeenCalled();
    vi.stubGlobal("confirm", () => true);
    await click(m, "補寄未寄出的");
    expect(h.resend).toHaveBeenCalledWith("2026-11", true);
    await m.unmount();
  });

  it("作廢要填原因", async () => {
    h.get.mockResolvedValue(data({ employees: [person({ paid: 30000, remaining: 0, payments: [{ id: "pay1", paidOn: "2026-12-05", method: "cash", amount: 30000, note: null }] })] }));
    h.voidPay.mockResolvedValue({ id: "pay1" });
    const m = await show();
    (window as unknown as { prompt: () => string }).prompt = () => " ";
    await click(m, "作廢");
    expect(h.voidPay).not.toHaveBeenCalled();
    expect(m.text()).toContain("要填作廢原因");
    (window as unknown as { prompt: () => string }).prompt = () => "金額打錯";
    await click(m, "作廢");
    expect(h.voidPay).toHaveBeenCalledWith("pay1", "金額打錯");
    await m.unmount();
  });

  it("0219 未套用：說明原因、不給確認，頁面不壞", async () => {
    h.get.mockResolvedValue(data({ available: false, employees: [] }));
    const m = await show();
    expect(m.text()).toContain("發薪紀錄尚未開通");
    expect(button(m, "確認已發薪")).toBeUndefined();
    await m.unmount();
  });
});

describe("純函式", () => {
  it("補登舊月份、沒設定寄信時預設不寄", () => {
    const on = { autoEmail: true, mailConfigured: true };
    expect(defaultSendEmail(on, "2026-12-05", "2026-12-27")).toBe(true);
    expect(defaultSendEmail(on, "2026-02-05", "2026-12-27")).toBe(false);
    expect(defaultSendEmail({ ...on, mailConfigured: false }, "2026-12-05", "2026-12-05")).toBe(false);
  });

  it("寄信失敗的訊息要點名，並說明發薪紀錄已存", () => {
    const text = confirmResultText({ recorded: 2, skipped: [], email: { status: "sent", sent: 1, skipped: [{ employeeId: "e1", reason: "no_recipient" }] } }, () => "測試甲");
    expect(text).toContain("已記錄 2 筆");
    expect(text).toContain("測試甲：沒有 email");
    expect(confirmResultText({ recorded: 1, skipped: [], email: { status: "failed", sent: 0, skipped: [] } }, String)).toContain("發薪紀錄不受影響");
  });

  it("批次列印：每人一頁、只叫一次列印、姓名有跳脫", () => {
    const slip = (id: string) => ({ id, employee_id: id, period: "2026-11", base: 1, gross: 1, net: 1, status: "finalized", breakdown: {} }) as unknown as PayslipRow;
    const out = payslipsPrintHtml([slip("a"), slip("b")], (id) => `<${id}>`);
    expect(out.match(/class="page"/g)).toHaveLength(2);
    expect(out.match(/window\.print/g)).toHaveLength(1);
    expect(out.match(/<body>/g)).toHaveLength(1);
    expect(out).toContain("&lt;a&gt;");
    expect(out).toContain("&lt;b&gt;");
  });
});
