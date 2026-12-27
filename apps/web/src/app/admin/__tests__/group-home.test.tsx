import type { ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { HeadlineTile, Load } from "@/lib/boss-dashboard";
import { EMPTY_CASHFLOW_FILTERS, type Cashflow, type CashflowFilters, type CashflowRow, type GroupStatus } from "@/lib/group-status";
import { GroupHome } from "../_group-home";
import { CashflowView } from "../cashflow/_view";

// 名稱、金額都是假的（repo 是公開的）。
const text = (html: string) => html.replace(/<[^>]+>/g, "|").replace(/\|+/g, "|");
const row = (id: string, over: Partial<CashflowRow> = {}): CashflowRow => ({
  id,
  direction: "in",
  date: "2026-03-05",
  status: "received",
  companyId: "a",
  companyName: "甲公司",
  projects: [{ id: "p1", code: "T01", name: "測試案一" }],
  item: "第 1 期",
  party: "測試業主",
  amount: 1000,
  withheld: 0,
  overdueDays: null,
  affiliate: false,
  counted: true,
  ref: { type: "project", id: "p1" },
  ...over,
});
const base: GroupStatus = {
  today: "2026-03-10",
  multiCompany: false,
  projects: { active: 2, attention: [{ id: "p1", code: "T01", name: "測試案一", companyName: "甲公司", contractAmount: 860_000, receivedPct: 24.4, overdueDays: 8 }] },
  attendance: { dayOff: null, expected: 9, arrived: 5, onLeave: 1, late: 2, absent: 3, notYet: 0, holidayWork: 0 },
  payroll: { latest: { period: "2026-02", people: 8, drafts: 0, gross: 300_000, net: 250_000 }, previous: { period: "2026-01", people: 7, drafts: 0, gross: 280_000, net: 240_000 } },
  recent: [row("r1")],
};
const tile: HeadlineTile = { key: "received", label: "已收款", loading: false, value: "1", sub: null, href: "/x", tone: "normal" };

function home(status: Load<GroupStatus>, over: Partial<ComponentProps<typeof GroupHome>> = {}): string {
  return renderToStaticMarkup(
    <GroupHome
      period={{ year: 2026, month: null }}
      onPeriodChange={() => {}}
      thisYear={2026}
      status={status}
      qualityIssues={0}
      tiles={[tile]}
      people={{ loading: false, error: null, data: { active: 9, hires: 1, exits: 0 } }}
      todo={{ items: [], state: { loading: false, error: null }, incomplete: false }}
      {...over}
    />,
  );
}
const ok = (over: Partial<GroupStatus> = {}) => home({ loading: false, error: null, data: { ...base, ...over } });

describe("首頁集團狀況", () => {
  it("專案、出缺勤、發薪、最近款項都有，且保留舊錨點", () => {
    const html = ok();
    const t = text(html);
    expect(html).toContain('id="group-overview"');
    expect(html).toContain('href="/admin/group-overview?year=2026"');
    expect(t).toContain("進行中 2 案");
    expect(t).toContain("已收 24%");
    expect(t).toContain("逾期 8 天");
    expect(t).toContain("應到 9 人");
    expect(t).toContain("應發較 1 月 +2 萬，人數 7 → 8");
    expect(t).toContain("已定案，8 人");
    expect(t).toContain("|+1,000|");
    expect(t).not.toContain("待核對");
    expect(text(home({ loading: false, error: null, data: base }, { qualityIssues: 3 }))).toContain("3 筆資料待核對");
  });

  it("單塊讀不到只影響那一塊，不會顯示 0", () => {
    const t = text(ok({ projects: null, attendance: null }));
    expect(t).toContain("|專案|全部專案|暫時讀不到|");
    expect(t).toContain("今天出缺勤暫時讀不到");
    expect(t).not.toContain("進行中 0 案");
    expect(t).toContain("應發合計");
    expect(text(ok({ payroll: null, recent: null })).match(/暫時讀不到/g)).toHaveLength(2);
  });

  it("整支失敗：三張卡與最近款項都說讀不到；在職人數讀不到是「—」", () => {
    const t = text(home({ loading: false, error: "boom", data: null }, { people: { loading: false, error: "boom", data: null } }));
    expect(t).toContain("在職|—|暫時讀不到");
    expect(t).not.toMatch(/尚無薪資單|還沒有收款|沒有進行中/);
  });

  it("上班日但沒有應到人員：寫清楚，不列一排 0；比例無條件捨去；載入中有給讀屏的文字", () => {
    const none = { ...base.attendance!, expected: 0, arrived: 0, late: 0, absent: 0, onLeave: 2 };
    const t = text(ok({ attendance: none }));
    expect(t).toContain("今天沒有應到人員，2 人請假或出差");
    expect(t).not.toMatch(/未打卡|應到 0 人/);
    expect(text(ok({ projects: { active: 1, attention: [{ ...base.projects!.attention[0], receivedPct: 99.6 }] } }))).toContain("已收 99%");
    expect(home({ loading: true, error: null, data: null })).toMatch(/role="status"[^>]*>集團狀況載入中</);
    expect(ok()).toMatch(/role="status"[^>]*><\/p>/);
  });

  it("休假日、尚無薪資單、沒有款項、沒有專案各有自己的說法", () => {
    const t = text(ok({ attendance: { ...base.attendance!, dayOff: "休息日", holidayWork: 2 }, payroll: { latest: null, previous: null }, recent: [], projects: { active: 0, attention: [] } }));
    expect(t).toContain("今天休假日（休息日），2 人出勤");
    expect(t).not.toContain("未打卡");
    expect(t).toContain("尚無薪資單");
    expect(t).toContain("還沒有收款或匯出紀錄");
    expect(t).toContain("目前沒有進行中的專案");
  });
});

describe("款項往來頁", () => {
  const html = (rows: CashflowRow[], over: Partial<Cashflow> = {}, state: Partial<Load<Cashflow>> = {}, filters: Partial<CashflowFilters> = {}) =>
      renderToStaticMarkup(
        <CashflowView
          state={{ loading: false, error: null, data: { period: { year: 2026, month: null }, today: "2026-03-10", companies: [{ id: "a", name: "甲公司" }], rows, outsideOpen: { count: 0, amount: 0 }, ...over }, ...state }}
          period={{ year: 2026, month: null }}
          onPeriodChange={() => {}}
          thisYear={2026}
          filters={{ ...EMPTY_CASHFLOW_FILTERS, ...filters }}
          onFiltersChange={() => {}}
          names={new Map([["old", "去年的專案"], ["b", "乙公司"]])}
          onExport={() => {}}
        />,
      );
  const view = (...args: Parameters<typeof html>) => text(html(...args));

  it("合計、逐筆、沒有日期另成一組；單一公司不列公司欄", () => {
    const t = view([row("a"), row("b", { direction: "out", status: "paid", amount: 300 }), row("c", { date: null, status: "unbilled", counted: false, amount: null })]);
    expect(t).toContain("收入合計 |1,000|");
    expect(t).toContain("匯出合計 |300|");
    expect(t).toContain("差額 |700|");
    expect(t).toContain("沒有日期（1 筆，不計入合計）");
    expect(t).toContain("金額未定");
    expect(t).not.toContain("|公司|");
    expect(view([row("a")], { companies: [{ id: "a", name: "甲公司" }, { id: "b", name: "乙公司" }] })).toContain("|公司|");
  });

  it("其他期間的未收款有提示；沒有款項、讀取失敗分開說，失敗不顯示 0", () => {
    expect(view([row("a")], { outsideOpen: { count: 2, amount: 500 } })).toContain("另有 2 筆其他期間請款的未收款（500 元）");
    expect(view([])).toContain("2026 年全年沒有款項");
    const failed = view([], {}, { error: "boom", data: null });
    expect(failed).toContain("款項讀不到：boom");
    expect(failed).not.toContain("收入合計");
  });

  it("換年度後選中的專案不在新清單：已套用條件仍寫名稱，空清單說「沒有符合條件」而不是「沒有款項」", () => {
    const t = view([row("a")], {}, {}, { projectId: "old" });
    expect(t).toContain("專案：去年的專案");
    expect(t).toContain("沒有符合條件的款項");
    expect(t).not.toContain("2026 年全年沒有款項");
    // 名稱不明（重新整理後）也不會假裝沒選
    expect(view([row("a")], {}, {}, { projectId: "gone" })).toContain("專案：已選的專案");
    // 公司跟著左下角的公司切換，頁首已標示，不列進「已套用條件」。
    expect(view([row("a")], {}, {}, { companyId: "b" })).not.toContain("公司：");
  });

  it("載入中不能匯出，也有給讀屏的文字；載入完可以匯出", () => {
    const button = (h: string) => /<button[^>]*>(?:(?!<\/button>).)*匯出 CSV/.exec(h)![0].split("<button").at(-1)!;
    const busy = html([row("a")], {}, { loading: true });
    expect(button(busy)).toContain("disabled=\"\"");
    expect(busy).toMatch(/role="status"[^>]*>款項載入中</);
    expect(button(html([row("a")]))).not.toContain("disabled=\"\"");
  });

  it("填了入帳金額、沒填入帳日：說明首頁與應收頁仍算未收", () => {
    const undated = row("u", { date: null, counted: false, amount: 500 });
    expect(view([row("a"), undated])).toContain("有 1 筆收款（500 元）填了入帳金額、沒填入帳日：這裡列在「沒有日期」，首頁與應收頁仍算未收款");
    // 篩「未收」時那筆不在清單裡，更需要說明；看「付」時無關
    expect(view([undated], {}, {}, { status: "open" })).toContain("仍算未收款");
    expect(view([undated], {}, {}, { dir: "out" })).not.toContain("仍算未收款");
    expect(view([row("a")])).not.toContain("仍算未收款");
  });
});
