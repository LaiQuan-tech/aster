/** 即時薪資：清單那一格、明細、和薪資單對照、讀取中不擋畫面。全部假資料。 */
import { renderToStaticMarkup } from "react-dom/server";
import { act } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { deferred, installMiniDom, mount } from "@/test-utils/mini-dom";
import {
  livePayCell,
  livePayCompareText,
  livePayNotes,
  shortDate,
  type LivePayEmployee,
  type LivePayItem,
  type LivePayLoad,
  type LivePayResponse,
} from "@/lib/live-pay-api";

const h = vi.hoisted(() => ({ live: vi.fn() }));
vi.mock("@/lib/live-pay-api", async (o) => ({ ...(await o<object>()), getLivePay: h.live }));
installMiniDom();
const { LivePayCellView, LivePayDetail, useLivePay } = await import("../LivePay");

const money = (v: number) => v.toLocaleString("en-US");
const item = (key: string, label: string, live: number, payslip: number | null = null): LivePayItem => ({ key, label, live, payslip, differs: payslip !== null && payslip !== live });
const items = (over: Record<string, [number, number | null]> = {}): LivePayItem[] =>
  (
    [
      ["base", "本薪", 40000],
      ["overtimePay", "加班費", 533],
      ["nightPay", "夜間加給", 0],
      ["gross", "應發", 40533],
      ["leaveDeduction", "請假扣款", 1333],
      ["laborInsurance", "勞保", 1002],
      ["healthInsurance", "健保", 622],
      ["totalDeductions", "扣款合計", 2957],
      ["net", "實發", 37576],
    ] as Array<[string, string, number]>
  ).map(([key, label, live]) => (over[key] ? item(key, label, over[key]![0], over[key]![1]) : item(key, label, live)));
const person = (over: Partial<LivePayEmployee> = {}): LivePayEmployee => ({
  employeeId: "e1", status: "ok", method: "monthly", net: 37576, gross: 40533, totalDeductions: 2957, items: items(), dataThrough: "2026-12-24", futureDays: 0, fromApprovedSheet: false, payslip: null, ...over,
});
const response = (employees: LivePayEmployee[], over: Partial<LivePayResponse> = {}): LivePayResponse => ({ period: "2026-12", state: "current", asOf: "2026-12-27", computedAt: "2026-12-27T04:00:00.000Z", employees, ...over });
const ready = (employees: LivePayEmployee[], over: Partial<LivePayResponse> = {}): LivePayLoad => ({ phase: "ready", data: response(employees, over) });
const viewOf = (load: LivePayLoad) => ({ load, of: (id: string) => (load.phase === "ready" ? load.data.employees.find((e) => e.employeeId === id) : undefined) });
const mismatched = () =>
  person({
    items: items({ overtimePay: [533, 0], gross: [40533, 40000], net: [37576, 37043] }).map((i) => (i.payslip === null ? { ...i, payslip: i.live } : i)),
    payslip: { id: "p1", status: "draft", net: 37043, matches: false, differences: [item("overtimePay", "加班費", 533, 0), item("gross", "應發", 40533, 40000), item("net", "實發", 37576, 37043)] },
  });

// 一定要用大括號：mockReset() 會回傳 mock 本身，直接回傳會被 vitest 當成「測完要呼叫的清理函式」。
beforeEach(() => {
  h.live.mockReset();
});

describe("清單那一格（livePayCell）", () => {
  it("算得出來：實發金額＋算到哪一天", () => {
    expect(livePayCell(ready([person()]), person(), money)).toEqual({ text: "37,576", sub: "算到 12/27", tone: "ok", mismatch: false });
  });
  it("沒有薪資資料：寫明「還沒有薪資資料」，不是 0", () => {
    const none = livePayCell(ready([]), { employeeId: "e9", status: "no_salary" }, money);
    expect(none.text).toBe("還沒有薪資資料");
    expect(none.text).not.toContain("0");
    // 回應裡根本沒有這個人也一樣
    expect(livePayCell(ready([]), undefined, money).text).toBe("還沒有薪資資料");
  });
  it("薪資設定不完整、讀取中、沒讀到、未來月份", () => {
    expect(livePayCell(ready([]), { employeeId: "e", status: "wage_missing" }, money).text).toBe("薪資設定不完整");
    expect(livePayCell({ phase: "loading" }, undefined, money).text).toBe("計算中…");
    expect(livePayCell({ phase: "error", message: "x" }, undefined, money).text).toBe("沒有讀到");
    expect(livePayCell(ready([], { state: "future", asOf: null }), undefined, money)).toMatchObject({ text: "—", sub: "這個月還沒到" });
  });
  it("過去月份寫整個月；有薪資單時寫相同或不同", () => {
    expect(livePayCell(ready([], { state: "past", asOf: "2026-11-30" }), person(), money).sub).toBe("整個月");
    const same = person({ payslip: { id: "p", status: "draft", net: 37576, matches: true, differences: [] } });
    expect(livePayCell(ready([same]), same, money)).toMatchObject({ sub: "算到 12/27 · 和薪資單相同", mismatch: false });
    expect(livePayCell(ready([mismatched()]), mismatched(), money)).toMatchObject({ text: "37,576", sub: "算到 12/27 · 和薪資單不同", tone: "warn", mismatch: true });
  });
});

describe("說明句", () => {
  it("月薪制：講明本薪是整月、不按天折算，加班與扣款算到哪一天", () => {
    const notes = livePayNotes(person(), "current", "2026-12-27");
    expect(notes[0]).toBe("本薪、勞健保、勞退是整個月的金額，不按天數折算；加班費和請假、遲到扣款算到 12/27。");
    expect(notes).toContain("最後一筆出勤資料是 12/24。");
  });
  it("時薪制、日薪制：只算到那天為止的工時／天數", () => {
    expect(livePayNotes(person({ method: "hourly" }), "current", "2026-12-27")[0]).toContain("只算到 12/27 為止已經打卡的工時");
    expect(livePayNotes(person({ method: "by_attendance_days" }), "current", "2026-12-27")[0]).toContain("只算到 12/27 為止有出勤的天數");
  });
  it("過去月份、月表已核准、沒有出勤資料、今天之後已登記的請假", () => {
    expect(livePayNotes(person(), "past", "2026-11-30")[0]).toContain("整個月的出勤");
    expect(livePayNotes(person({ fromApprovedSheet: true }), "current", "2026-12-27")).toContain("出勤月表已經核准，出勤照核准時的內容計算。");
    expect(livePayNotes(person({ dataThrough: null }), "current", "2026-12-27")).toContain("這個月還沒有出勤資料。");
    expect(livePayNotes(person({ futureDays: 2 }), "current", "2026-12-27").join("")).toContain("另有 2 天是 12/27 之後");
    expect(livePayNotes(person({ futureDays: 2 }), "past", "2026-11-30").join("")).not.toContain("另有");
  });
  it("和薪資單對照的那一句", () => {
    expect(livePayCompareText(person())).toBeNull();
    expect(livePayCompareText(mismatched())).toEqual({ text: "和這個月的薪資單（草稿）有 3 項不同：加班費、應發、實發。薪資單產生之後資料又有變動，重新執行薪資就會更新。", mismatch: true });
    const fin = mismatched();
    fin.payslip!.status = "finalized";
    expect(livePayCompareText(fin)!.text).toContain("（已定案）");
    expect(livePayCompareText(fin)!.text).toContain("加減項更正");
    expect(livePayCompareText(person({ payslip: { id: "p", status: "finalized", net: 1, matches: true, differences: [] } }))).toEqual({ text: "和這個月的薪資單（已定案）每一項都相同。", mismatch: false });
  });
  it("shortDate", () => {
    expect(shortDate("2026-01-05")).toBe("1/5");
    expect(shortDate(null)).toBe("");
  });
});

describe("明細（LivePayDetail）", () => {
  const html = (load: LivePayLoad, id = "e1") => renderToStaticMarkup(<LivePayDetail view={viewOf(load)} employeeId={id} />);

  it("逐項列出金額；金額是 0 的小項不列，本薪、應發、扣款合計、實發一定列", () => {
    const out = html(ready([person()]));
    for (const s of ["即時薪資", "只供核對，不會存檔", "本薪", "加班費", "請假扣款", "勞保", "健保", "應發", "扣款合計", "實發", "37,576", "不按天數折算"]) expect(out).toContain(s);
    expect(out).not.toContain("夜間加給");
    // 沒有薪資單：沒有「薪資單」那一欄，也沒有對照句
    expect(out).not.toContain(">薪資單<");
    expect(out).not.toContain("live-pay-compare");
  });

  it("有薪資單且不同：兩欄並排，不同的列標出來", () => {
    const out = html(ready([mismatched()]));
    expect(out).toContain(">薪資單<");
    expect(out).toContain("有 3 項不同：加班費、應發、實發");
    for (const key of ["overtimePay", "gross", "net"]) expect(out).toContain(`live-pay-diff-${key}`);
    expect(out).not.toContain("live-pay-diff-base");
    expect(out.match(/>不同</g)).toHaveLength(3);
    expect(out).toContain("37,043");
  });

  it("沒有薪資資料、設定不完整、未來月份、讀取中、沒讀到：各有一句白話，沒有金額表", () => {
    expect(html(ready([{ employeeId: "e1", status: "no_salary" }]))).toContain("還沒有薪資資料");
    expect(html(ready([]))).toContain("還沒有薪資資料");
    expect(html(ready([{ employeeId: "e1", status: "wage_missing" }]))).toContain("薪資設定不完整");
    expect(html(ready([], { state: "future", asOf: null }))).toContain("這個月還沒到");
    expect(html({ phase: "loading" })).toContain("計算中");
    expect(html({ phase: "error", message: "即時薪資沒有讀到" })).toContain("即時薪資沒有讀到，請重新整理再看一次。");
    for (const load of [ready([]), { phase: "loading" } as LivePayLoad]) expect(html(load)).not.toContain("<table");
  });

  it("每個人只看到自己的金額", () => {
    const load = ready([person(), person({ employeeId: "e2", net: 51234, items: items({ net: [51234, null] }) })]);
    expect(html(load, "e1")).not.toContain("51,234");
    expect(html(load, "e2")).toContain("51,234");
  });
});

describe("useLivePay：另外讀、不擋畫面", () => {
  function Probe({ period, refreshKey = 0, enabled = true }: { period: string; refreshKey?: number; enabled?: boolean }) {
    const view = useLivePay(period, enabled, refreshKey);
    return (
      <div>
        <p>清單先出來</p>
        <LivePayCellView view={view} employeeId="e1" />
      </div>
    );
  }

  it("還沒回來：畫面照常顯示，那一格寫計算中；回來後換成金額", async () => {
    const d = deferred<LivePayResponse>();
    h.live.mockReturnValue(d.promise);
    const m = await mount(<Probe period="2026-12" />);
    expect(m.text()).toContain("清單先出來");
    expect(m.text()).toContain("計算中…");
    await act(async () => d.resolve(response([person()])));
    expect(m.text()).toContain("37,576");
    expect(m.text()).toContain("算到 12/27");
    await m.unmount();
  });

  it("讀取失敗：寫沒有讀到，不當成 0", async () => {
    let fail: (err: Error) => void = () => {};
    h.live.mockReturnValue(new Promise<LivePayResponse>((_, reject) => (fail = reject)));
    const m = await mount(<Probe period="2026-12" />);
    await act(async () => fail(new Error("boom")));
    expect(m.text()).toContain("沒有讀到");
    expect(m.text()).not.toContain("0");
    await m.unmount();
  });

  it("換月份：舊月份晚回來的結果丟掉，不會顯示成新月份的金額", async () => {
    const dec = deferred<LivePayResponse>();
    const nov = deferred<LivePayResponse>();
    h.live.mockImplementation((p: string) => (p === "2026-12" ? dec.promise : nov.promise));
    const m = await mount(<Probe period="2026-12" />);
    await m.rerender(<Probe period="2026-11" />);
    await act(async () => nov.resolve(response([person({ net: 11111 })], { period: "2026-11", state: "past", asOf: "2026-11-30" })));
    await act(async () => dec.resolve(response([person({ net: 99999 })])));
    expect(m.text()).toContain("11,111");
    expect(m.text()).not.toContain("99,999");
    await m.unmount();
  });

  it("月份還沒決定不讀；動作之後（refreshKey 變）重算", async () => {
    h.live.mockResolvedValue(response([person()]));
    const m = await mount(<Probe period="2026-12" enabled={false} />);
    expect(h.live).not.toHaveBeenCalled();
    await m.rerender(<Probe period="2026-12" />);
    await m.rerender(<Probe period="2026-12" refreshKey={1} />);
    expect(h.live.mock.calls).toEqual([["2026-12"], ["2026-12"]]);
    await m.unmount();
  });
});
