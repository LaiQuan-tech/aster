/** 放款單：載入不改值、分攤自動加總、付款公司帶入、「其他」只留一格收款名稱。全部假資料。 */
import { act } from "react";
import { describe, expect, it, vi } from "vitest";
import { installMiniDom, mount, propsOf, type Mounted } from "@/test-utils/mini-dom";
import type { Payable } from "@/lib/disbursements-api";

installMiniDom();
const { default: DisbursementForm } = await import("../DisbursementForm");

const companies = [
  { id: "c1", name: "預設公司", isDefault: true, isActive: true },
  { id: "c2", name: "專案公司", isDefault: false, isActive: true },
] as never[];
const payable = (id: string, company: string | null, over: Partial<Payable> = {}) => ({
  projectId: "p1", projectName: "測試專案", projectCode: null, subcontractId: "s1", subcontractPaymentId: id, installmentNo: 1,
  vendorId: null, vendorName: "測試工作室", grossAmount: 1000, withheldAmount: 100, netAmount: 900, projectCompanyId: company, ...over,
}) as unknown as Payable;

async function open(initial: object, payables: Payable[] = []) {
  const onSubmit = vi.fn();
  const m = await mount(
    <DisbursementForm vendors={[]} companies={companies} projects={[{ id: "p1", name: "測試專案" } as never]} payables={payables} initial={initial as never} submitLabel="送出測試" onSubmit={onSubmit} />,
  );
  return { m, onSubmit };
}
const byLabel = (m: Mounted, label: string) => m.all((n) => n.attrs["aria-label"] === label)[0]!;
const click = (m: Mounted, text: string) => act(async () => void propsOf(m.all((n) => n.nodeName === "BUTTON" && n.textContent === text)[0]!).onClick({}));
const change = (m: Mounted, label: string, value: string) => act(async () => void propsOf(byLabel(m, label)).onChange({ target: { value } }));

const saved = {
  id: "d1", payeeKind: "other", payeeName: "測試收款人", payingCompanyId: "c2", method: "transfer", amount: 700, withheldAmount: 0,
  hasInvoice: false, invoiceNo: "ZZ00000001", purpose: "印刷", status: "draft", allocations: [],
};

describe("DisbursementForm", () => {
  it("載入既有單不改就存：金額、付款公司、已取得發票都和原本一樣", async () => {
    const { m, onSubmit } = await open(saved);
    await click(m, "送出測試");
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit.mock.calls[0]![0]).toMatchObject({ amount: 700, withheldAmount: 0, payingCompanyId: "c2", hasInvoice: false, invoiceNo: "ZZ00000001", payeeName: "測試收款人", allocations: [] });
    await m.unmount();
  });

  it("「其他」只有收款方名稱與帳戶戶名，沒有重複的收款戶名", async () => {
    const { m } = await open(saved);
    const labels = m.all((n) => n.nodeName === "LABEL").map((n) => n.textContent);
    expect(labels.filter((t) => t === "收款戶名")).toEqual([]);
    expect(labels.some((t) => t.startsWith("收款方名稱"))).toBe(true);
    await m.unmount();
  });

  it("填發票號碼自動勾已取得發票", async () => {
    const { m, onSubmit } = await open({ ...saved, invoiceNo: null });
    await change(m, "發票號碼", "ZZ00000002");
    await click(m, "送出測試");
    expect(onSubmit.mock.calls[0]![0]).toMatchObject({ hasInvoice: true, invoiceNo: "ZZ00000002" });
    await m.unmount();
  });

  it("從應付開單：顯示帶入來源；人改過付款公司就照人的", async () => {
    const alloc = { key: "k1", projectId: "p1", subcontractId: "s1", subcontractPaymentId: "pay-1", vendorId: null, amount: "1000", withheldAmount: "100", note: "", fromPayable: true };
    const { m, onSubmit } = await open(
      { payeeKind: "other", payeeName: "測試工作室", payingCompanyId: "c2", method: "transfer", amount: 900, withheldAmount: 100, allocations: [alloc] },
      [payable("pay-1", "c2")],
    );
    expect(m.text()).toContain("依專案承接公司帶入");
    expect(m.text()).toContain("三格依下方分攤自動加總");
    await change(m, "付款公司", "c1");
    expect(m.text()).not.toContain("依專案承接公司帶入");
    await click(m, "送出測試");
    expect(onSubmit.mock.calls[0]![0]).toMatchObject({ payingCompanyId: "c1", amount: 900, withheldAmount: 100 });
    await m.unmount();
  });

  it("取消勾選過已取得發票：清空號碼重打也不再自動勾（載入時就沒勾的也一樣）", async () => {
    const { m, onSubmit } = await open({ ...saved, invoiceNo: null });
    await change(m, "發票號碼", "ZZ1");
    const box = m.all((n) => n.nodeName === "INPUT").find((n) => (propsOf(n).type as unknown) === "checkbox")!;
    await act(async () => void propsOf(box).onChange({ target: { checked: false } }));
    await change(m, "發票號碼", "");
    await change(m, "發票號碼", "ZZ2");
    await click(m, "送出測試");
    expect(onSubmit.mock.calls[0]![0]).toMatchObject({ hasInvoice: false, invoiceNo: "ZZ2" });
    await m.unmount();
    const again = await open(saved);
    await change(again.m, "發票號碼", "");
    await change(again.m, "發票號碼", "ZZ3");
    await click(again.m, "送出測試");
    expect(again.onSubmit.mock.calls[0]![0]).toMatchObject({ hasInvoice: false, invoiceNo: "ZZ3" });
    await again.m.unmount();
  });

  const row = (id: string) => ({ key: id, projectId: "p1", subcontractId: "s1", subcontractPaymentId: id, vendorId: null, amount: "1000", withheldAmount: "100", note: "", fromPayable: true });
  const draft = { payeeKind: "other", payeeName: "測試工作室", method: "transfer", amount: 900, withheldAmount: 100 };
  const value = (m: Mounted, label: string) => propsOf(byLabel(m, label)).value as unknown;
  const removeFirst = (m: Mounted) => act(async () => void propsOf(m.all((n) => n.nodeName === "BUTTON" && n.textContent === "移除")[0]!).onClick({}));
  const selectWith = (m: Mounted, option: string) => m.all((n) => n.nodeName === "SELECT" && n.textContent.includes(option))[0]!;
  const addPayable = async (m: Mounted, id: string) => {
    await act(async () => void propsOf(selectWith(m, "選擇專案…")).onChange({ target: { value: "p1" } }));
    await act(async () => void propsOf(selectWith(m, "選擇期款…")).onChange({ target: { value: id } }));
    await click(m, "＋ 加入這筆期款");
  };

  it("移除期款：付款公司重算，沒有期款回預設公司、提示消失", async () => {
    const { m } = await open({ ...draft, payingCompanyId: "", allocations: [row("pay-1"), row("pay-2")] }, [payable("pay-1", "c1"), payable("pay-2", "c2")]);
    expect(m.text()).toContain("分屬不同公司");
    await removeFirst(m);
    expect(value(m, "付款公司")).toBe("c2");
    expect(m.text()).toContain("依專案承接公司帶入");
    await removeFirst(m);
    expect(value(m, "付款公司")).toBe("c1");
    expect(m.text()).not.toContain("依專案承接公司帶入");
    await m.unmount();
  });

  it("加入抬頭不同的期款：收據抬頭留空、移除後恢復；人選過的不動", async () => {
    const list = [payable("pay-1", "c2", { receiptIssuerCompanyId: "c1" }), payable("pay-2", "c2", { receiptIssuerCompanyId: "c2" })];
    const initial = { ...draft, payingCompanyId: "c2", receiptIssuerCompanyId: "c1", allocations: [row("pay-1")] };
    const { m } = await open(initial, list);
    await addPayable(m, "pay-2");
    expect(value(m, "收據抬頭")).toBe("");
    await removeFirst(m);
    expect(value(m, "收據抬頭")).toBe("c2");
    await m.unmount();
    const manual = await open(initial, list);
    await change(manual.m, "收據抬頭", "c1");
    await change(manual.m, "付款公司", "c1");
    await addPayable(manual.m, "pay-2");
    await removeFirst(manual.m);
    expect([value(manual.m, "收據抬頭"), value(manual.m, "付款公司")]).toEqual(["c1", "c1"]);
    await manual.m.unmount();
  });
});
