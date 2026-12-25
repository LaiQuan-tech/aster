import { act } from "react";
import { expect, it, vi } from "vitest";
import { deferred, installMiniDom, mount, propsOf } from "@/test-utils/mini-dom";

// 全部假資料。重新整理途中老闆做了決定：畫面不能變回「尚未決定」。
const h = vi.hoisted(() => ({ overview: vi.fn(), late: vi.fn(), decide: vi.fn() }));
vi.mock("@/lib/punch-overview", async (o) => ({ ...(await o<object>()), getPunchOverview: h.overview }));
vi.mock("@/lib/late-reports-api", async (o) => ({ ...(await o<object>()), getLateReports: h.late, decideLateReport: h.decide }));
vi.mock("@/lib/ess-state", () => ({ invalidateEssState: vi.fn() }));
vi.mock("@/components/admin-ui", async (o) => ({ ...(await o<object>()), useToast: () => ({ show() {} }) }));
vi.mock("./punch-bits", () => ({ PunchTime: () => null, Tag: () => null }));
installMiniDom();
const { DayView } = await import("./DayView");

const DAY = "2026-12-24";
const overview = {
  from: DAY, to: DAY, today: DAY, timezone: "Asia/Taipei",
  employees: [{
    id: "e1", empNo: "T01", name: "測試員工", deptName: null,
    days: [{ date: DAY, lateMinutes: 5, workedMinutes: 0, in: null, out: null, tags: [], statusLabel: "遲到", statusTone: "amber", shift: { label: "09:00", source: "x" } }],
  }],
};
const report = (decision: string | null) => ({
  id: "l1", employeeId: "e1", employeeName: "測試員工", workDate: DAY, punchAt: `${DAY}T01:05:00Z`, lateMinutes: 5, reason: "塞車",
  decision, decidedByEmpId: null, decidedByName: null, decidedAt: null, decisionNote: null,
});
const list = (decision: string | null) => ({ canDecide: true, lateReports: [report(decision)] });

it("重新整理途中做的決定不會被決定前發出的清單蓋掉", async () => {
  h.overview.mockResolvedValueOnce(overview);
  h.late.mockResolvedValueOnce(list(null));
  const m = await mount(<DayView filter={{} as never} />);
  const button = (label: string) => m.all((n) => n.localName === "button" && n.textContent === label)[0]!;

  expect(m.text()).toContain("塞車");
  const pill = () => m.all((n) => n.localName === "span" && /不影響全勤|未決定/.test(n.textContent)).map((n) => n.textContent);
  expect(pill().join()).toMatch(/未決定/);

  const slow = deferred<typeof overview>();
  h.overview.mockReturnValueOnce(slow.promise);
  h.late.mockResolvedValueOnce(list(null)).mockResolvedValueOnce(list("exempt"));
  h.decide.mockResolvedValue({ lateReport: report("exempt") });
  await act(async () => void propsOf(button("重新整理")).onClick());
  await act(async () => void propsOf(button("不影響全勤")).onClick());
  expect(pill().join()).not.toMatch(/未決定/);
  await act(async () => { slow.resolve(overview); await new Promise((r) => setTimeout(r, 0)); });
  expect(pill().join()).not.toMatch(/未決定/);
  expect(h.late).toHaveBeenCalledTimes(3);
  await m.unmount();
});
