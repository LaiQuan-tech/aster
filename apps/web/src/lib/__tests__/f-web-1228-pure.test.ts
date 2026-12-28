import { describe, expect, it } from "vitest";
import { filterBySettlement, settlementStatusOf } from "../attendance-settlement";
import { friendlyErrorText, friendlyMessageText } from "../error-text";
import { kpiWeightTotal } from "../kpi-defaults";
import { canRunGroupActions, payslipsMatchPeriod } from "../payroll-attention";
import { draftsToCosts, newCostDraft } from "@/components/vehicle-ui";
import { sumShown, type PayslipRow } from "@/app/admin/payroll/_components/payslip-bits";

describe("薪資全體動作的月份檢查", () => {
  const slips = [{ period: "2026-11" }, { period: "2026-11" }];
  it("月份、薪資單都對得上而且讀取成功才能按", () => {
    expect(canRunGroupActions({ period: "2026-11", dataPeriod: "2026-11", loadFailed: false, payslips: slips })).toBe(true);
    expect(canRunGroupActions({ period: "2026-12", dataPeriod: "2026-11", loadFailed: false, payslips: slips })).toBe(false);
    expect(canRunGroupActions({ period: "2026-12", dataPeriod: null, loadFailed: false, payslips: [] })).toBe(false);
    expect(canRunGroupActions({ period: "2026-11", dataPeriod: "2026-11", loadFailed: true, payslips: slips })).toBe(false);
  });
  it("混進一張別月的薪資單就不放行", () => {
    expect(payslipsMatchPeriod("2026-11", [...slips, { period: "2026-10" }])).toBe(false);
  });
});

describe("出勤結算狀態", () => {
  it("看 API 回的結算時間，篩選跟著走", () => {
    const rows = [{ created_at: "2026-12-01T00:00:00Z" }, { created_at: null }];
    expect(rows.map(settlementStatusOf)).toEqual(["settled", "unsettled"]);
    expect(filterBySettlement(rows, "settled")).toEqual([rows[0]]);
    expect(filterBySettlement(rows, "unsettled")).toEqual([rows[1]]);
    expect(filterBySettlement(rows, "all")).toHaveLength(2);
  });
});

describe("公務車費用金額", () => {
  const run = (amount: string) => draftsToCosts([{ ...newCostDraft("2026-12-01"), amount }]);
  it("兩位小數都收（含浮點誤差的數字），不會誤擋", () => {
    for (const a of ["280.35", "19.99", "64.1", "1,280.35", "500", "1.10"]) expect(run(a), a).toMatchObject({ ok: true, costs: [{ amount: Number(a.replace(",", "")) }] });
  });
  it("三位小數、0、負數、亂填照擋", () => {
    expect(run("19.999")).toEqual({ ok: false, message: "金額最多到小數點後 2 位" });
    for (const a of ["0", "-5", "abc"]) expect(run(a).ok, a).toBe(false);
  });
});

describe("考核權重合計", () => {
  it("小數權重不因浮點誤差變成不是 100", () => {
    const weights = [24.4, 39.8, 35.8];
    expect(weights.reduce((a, b) => a + b, 0)).not.toBe(100); // 直接相加是 99.99999999999999
    expect(kpiWeightTotal(weights.map((weight) => ({ weight })))).toBe(100);
    expect(kpiWeightTotal([33.3, 33.3, 33.4].map((weight) => ({ weight })))).toBe(100);
    expect(kpiWeightTotal([16.6, 16.6, 16.6, 16.6, 16.6, 17].map((weight) => ({ weight })))).toBe(100);
    expect(kpiWeightTotal([{ weight: 60 }, { weight: 39.99 }])).toBe(99.99);
  });
});

describe("工資清冊合計列", () => {
  it("＝畫面上各列數字相加（先取位再加）", () => {
    const rows = [1.0004, 1.0004, 1.0004].map((base) => ({ base }) as unknown as PayslipRow);
    expect(sumShown(rows, (p) => p.base)).toBe("3"); // 未取位相加會是 3.001
  });
});

describe("錯誤訊息白話", () => {
  it.each([
    ["[401] unauthorized", "登入已過期"],
    ["[403] forbidden", "沒有這個權限"],
    ["[404] not_found", "找不到這筆資料"],
    ["[409] conflict", "資料狀態已經改變"],
    ["[429] too_many", "操作太頻繁"],
    ["[500] boom", "系統暫時有問題"],
    ["Failed to fetch", "連不上伺服器"],
  ])("%s", (message, expected) => {
    expect(friendlyErrorText(new Error(message), "x")).toContain(expected);
    expect(friendlyMessageText(message, "x")).not.toMatch(/[a-z]{4}/i);
  });
  it("後端的中文說明優先；沒對到用備用說明", () => {
    expect(friendlyErrorText(Object.assign(new Error("[403] x"), { serverMessage: "只有老闆可以改" }), "x")).toBe("只有老闆可以改");
    expect(friendlyErrorText(new Error("[400] weird"), "儲存失敗")).toBe("儲存失敗");
  });
});
