/** 放款頁：專案頁捷徑 ?pay= 直接開單並帶付款公司；本月／本年旁提示只登記在專案頁的款項。假資料。 */
import { act } from "react";
import { expect, it, vi } from "vitest";
import { deferred, installMiniDom, mount, propsOf } from "@/test-utils/mini-dom";

const h = vi.hoisted(() => ({ replace: vi.fn(), query: "view=payables&pay=pay-1", form: null as null | { initial: Record<string, unknown> }, manual: vi.fn(), list: vi.fn(async (): Promise<unknown> => ({ disbursements: [] })) }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: h.replace, push() {} }),
  usePathname: () => "/admin/disbursements",
  useSearchParams: () => new URLSearchParams(h.query),
}));
vi.mock("next/link", () => ({ default: ({ children }: { children: never }) => <a>{children}</a> }));
vi.mock("@/components/DisbursementForm", async (o) => ({ ...(await o<object>()), default: (p: never) => ((h.form = p), <p>放款表單</p>) }));
vi.mock("@/lib/company-api", async (o) => ({ ...(await o<object>()), listVendors: async () => ({ vendors: [] }) }));
vi.mock("@/lib/projects-ext-api", async (o) => ({
  ...(await o<object>()),
  listCompanies: async () => ({ companies: [{ id: "c1", name: "預設", isDefault: true, isActive: true }, { id: "c2", name: "承接", isDefault: false, isActive: true }] }),
  listProjectsExt: async () => ({ projects: [] }), getReceivables: async () => ({ receivables: [], summary: {} }),
}));
vi.mock("@/lib/projects-api", async (o) => ({ ...(await o<object>()), listProjects: async () => ({ projects: [] }) }));
vi.mock("@/lib/disbursements-api", async (o) => ({
  ...(await o<object>()),
  getDisbursementSummary: async () => ({ monthTotal: 1000, yearTotal: 2000 }),
  getPayables: async () => ({
    today: "2026-12-27", summary: { count: 1, grossTotal: 1000, withheldTotal: 100, netTotal: 900 },
    payables: [{ projectId: "p1", projectName: "測試專案", subcontractId: "s1", subcontractPaymentId: "pay-1", installmentNo: 1, vendorId: null, vendorName: "測試工作室", grossAmount: 1000, withheldAmount: 100, netAmount: 900, payingCompanyId: null, projectCompanyId: "c2" }],
  }),
  listDisbursements: h.list,
  listManualPaidPayments: h.manual,
}));
installMiniDom();
const { clearPageCache } = await import("@/lib/page-cache");
const { default: Page } = await import("./page");

it("帶入專案承接公司與金額、清掉網址參數，並提示另有幾筆", async () => {
  h.manual.mockResolvedValue({ items: [{ paidOn: "2026-12-02", paidAmount: 300 }, { paidOn: "2026-02-02", paidAmount: 50 }] });
  const m = await mount(<Page />);
  expect(m.text()).toContain("放款表單");
  expect(h.form!.initial).toMatchObject({ payingCompanyId: "c2", amount: 900, withheldAmount: 100, payeeName: "測試工作室" });
  expect(h.replace).toHaveBeenCalledWith("/admin/disbursements?view=payables", { scroll: false });
  expect(m.text()).toContain("另有 1 筆 300 元只登記在專案頁");
  expect(m.text()).toContain("另有 2 筆 350 元只登記在專案頁");
  await m.unmount();
});

it("查不到只登記在專案頁的款項時：不顯示提示，頁面照常", async () => {
  h.manual.mockRejectedValue(new Error("[500] x"));
  h.query = "view=payables";
  const m = await mount(<Page />);
  expect(m.text()).toContain("本月放款");
  expect(m.text()).not.toContain("只登記在專案頁");
  expect(m.text()).not.toContain("[500]");
  await m.unmount();
});

it("放款紀錄沒有篩選時用頁面抓好的那份；回到本頁先畫上次的，更新完成前送簽停用", async () => {
  clearPageCache();
  h.manual.mockResolvedValue({ items: [] });
  h.query = "view=records";
  h.list.mockClear();
  h.list.mockResolvedValue({ disbursements: [{ id: "d1", payeeName: "測試廠商", amount: 500, withheldAmount: 0, status: "draft", allocations: [] }] });
  const submitButton = (m: Awaited<ReturnType<typeof mount>>) => m.all((n) => n.nodeName === "BUTTON" && n.textContent.trim() === "送簽")[0]!;
  const first = await mount(<Page />);
  expect(first.text()).toContain("測試廠商");
  expect(h.list).toHaveBeenCalledTimes(1);
  expect(propsOf(submitButton(first)).disabled).toBeFalsy();
  await first.unmount();

  const slow = deferred<unknown>();
  h.list.mockReturnValueOnce(slow.promise);
  const again = await mount(<Page />);
  expect(again.text()).toContain("測試廠商");
  expect(propsOf(submitButton(again)).disabled).toBe(true);
  await act(async () => slow.resolve({ disbursements: [] }));
  expect(again.text()).not.toContain("測試廠商");
  await again.unmount();
});
