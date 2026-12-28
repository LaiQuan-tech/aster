/** 打卡紀錄表：超過 200 列分批畫，按「顯示更多」才畫其餘的。假資料。 */
import { act } from "react";
import { expect, it, vi } from "vitest";
import { installMiniDom, mount, propsOf } from "@/test-utils/mini-dom";

vi.mock("next/link", () => ({ default: ({ children }: { children: never }) => <a>{children}</a> }));
vi.mock("next/navigation", () => ({ useRouter: () => ({}), useSearchParams: () => new URLSearchParams(""), usePathname: () => "/" }));
installMiniDom();
const { RecordsTable } = await import("./RecordsView");

it("250 筆先畫 200 列，顯示更多後全部畫出", async () => {
  const records = Array.from({ length: 250 }, (_, i) => ({ id: `p${i}`, employee_id: "e1", punch_at: "2026-12-01T01:00:00Z", type: "in", source: "web", lat: null, lng: null, device_id: null, geo_status: null }));
  const m = await mount(<RecordsTable records={records as never} show={{ dept: false, ip: false }} deptName={() => ""} empLabel={() => "王小明"} />);
  const rows = () => m.all((n) => n.nodeName === "TR").length - 1;
  expect(rows()).toBe(200);
  const more = m.all((n) => n.nodeName === "BUTTON" && n.textContent.includes("還有 50 筆"))[0]!;
  await act(async () => propsOf(more).onClick());
  expect(rows()).toBe(250);
  await m.unmount();
});
