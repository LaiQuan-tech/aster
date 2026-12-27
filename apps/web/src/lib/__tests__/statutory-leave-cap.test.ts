import { describe, expect, it } from "vitest";
import { leaveBalanceSummaryView, leaveTypeBalanceItems } from "../leave-balance-summary";
import {
  isWholeDayLeave,
  statutoryCapKindOf,
  statutoryCapLabel,
  statutoryOverText,
  statutoryQuotaFor,
  statutoryRemainingText,
} from "../statutory-leave-cap";

// 假資料（repo 公開）：假別 id 都是明顯的假值。
const TYPES = [
  { id: "t-personal", code: "personal", name: "事假" },
  { id: "t-family", code: "family_care", name: "家庭照顧假" },
  { id: "t-parental", code: "parental", name: "育嬰假" },
  { id: "t-marriage", code: "marriage", name: "婚假" },
  { id: "t-annual", code: "annual", name: "特休" },
];
const bucket = (leave_type_id: string, used: number, entitled = 0) => ({
  leave_type_id,
  entitled,
  used,
  deferred: 0,
  period_start: "2026-01-01",
  period_end: "2026-12-31",
  year: 2026,
});

describe("statutoryQuotaFor（ESS 送單提示／我的假別額度）", () => {
  it("事假：14 日池含家庭照顧假", () => {
    const q = statutoryQuotaFor([bucket("t-personal", 7.5), bucket("t-family", 4)], TYPES, "t-personal", "2026-11-01", 8);
    expect(q).toMatchObject({ kind: "personal", capHours: 112, usedHours: 11.5, remainingHours: 100.5, familyCareHours: 4 });
  });
  it("家庭照顧假：自身 7 日與事假池較緊者", () => {
    const q = statutoryQuotaFor([bucket("t-personal", 100), bucket("t-family", 4)], TYPES, "t-family", "2026-11-01", 8);
    expect(q).toMatchObject({ kind: "family_care", capHours: 56, usedHours: 4, remainingHours: 8 });
  });
  it("HR 已設額度、或不是法定假別 → null", () => {
    expect(statutoryQuotaFor([bucket("t-personal", 0, 40)], TYPES, "t-personal", "2026-11-01", 8)).toBeNull();
    expect(statutoryQuotaFor([], TYPES, "t-annual", "2026-11-01", 8)).toBeNull();
  });
  it("沒有桶 → 已請 0、剩全額", () => {
    expect(statutoryQuotaFor([], TYPES, "t-marriage", "2026-10-01", 8)).toMatchObject({ capHours: 112, remainingHours: 112 });
    expect(statutoryQuotaFor([], TYPES, "t-marriage", "2026-09-30", 8)).toMatchObject({ capHours: 64 });
  });
  it("育嬰假：2026 以日申請上限 30 日、2027 起育兒假 60 日", () => {
    expect(statutoryCapLabel("parental", "2026-12-31")).toBe("以日申請上限 30 日");
    expect(statutoryQuotaFor([], TYPES, "t-parental", "2027-01-01", 8)).toMatchObject({ capHours: 480, label: "育兒假 60 日" });
  });
});

describe("文字", () => {
  it("超過事假提示", () => {
    expect(statutoryOverText("personal", "2026-11-01")).toBe("要確認：事假已達法定 14 日上限，建議改請特休；仍要請事假需主管明確同意");
  });
  it("剩餘負數寫超過額度", () => {
    expect(statutoryRemainingText(-8, 8)).toBe("超過額度 1 天");
  });
  it("假別判斷與整日判斷", () => {
    expect(statutoryCapKindOf({ code: "x", name: "事假" })).toBe("personal");
    expect(isWholeDayLeave({ hours: 4, segments: [{ hours: 4 }] }, 8)).toBe(false);
    expect(isWholeDayLeave({ hours: 8, segments: [{ hours: 8 }] }, 8)).toBe(true);
  });
});

describe("簽核卡（source=statutory）", () => {
  const stat = {
    capped: true,
    source: "statutory" as const,
    remainingHours: 104.5,
    pendingHours: 0,
    usedHours: 7.5,
    hoursPerDay: 8,
    statutory: { kind: "personal" as const, capHours: 112, label: "法定事假一年 14 日，含家庭照顧假" },
  };
  it("顯示已請／剩（像特休）", () => {
    expect(leaveBalanceSummaryView(stat, 8, "事假")).toEqual({
      text: "事假已請 7.5 小時（約 7 時 30 分）／剩 104.5 小時（約 13 天 30 分）（法定事假一年 14 日，含家庭照顧假）",
      warning: null,
    });
  });
  it("本單會超過 → 標「超過額度」（不擋）", () => {
    const v = leaveBalanceSummaryView({ ...stat, remainingHours: 4 }, 8, "事假");
    expect(v?.warning).toContain("超過額度");
    expect(v?.warning).toContain("不擋");
  });
  it("育嬰假非整日 → 單位不合規", () => {
    const v = leaveBalanceSummaryView(
      { ...stat, unitNonCompliant: true, statutory: { kind: "parental" as const, capHours: 480, label: "育兒假 60 日" } },
      4,
      "育嬰假",
    );
    expect(v?.warning).toBe("要確認：請假單位應以日計");
  });
  it("各假別一覽：已請／剩；超過 → 超過額度紅字", () => {
    const [ok, over] = leaveTypeBalanceItems(
      [
        { leaveTypeId: "t-personal", name: "事假", current: true, ...stat, statutory: { ...stat.statutory, familyCareHours: 4 } },
        { leaveTypeId: "t-marriage", name: "婚假", current: false, ...stat, remainingHours: -8, statutory: { kind: "marriage" as const, capHours: 112, label: "法定婚假 14 日" } },
      ],
      8,
    );
    expect(ok!.text).toContain("（含家庭照顧假 4 小時）／剩 104.5 小時");
    expect(ok!.overused).toBe(false);
    expect(over!.text).toContain("超過額度 8 小時（法定婚假 14 日）");
    expect(over!.overused).toBe(true);
  });
});

describe("假別辨識（statutoryKind 優先、名稱 fallback）與班別整日", () => {
  it("statutoryKind 有值優先；sick → null", () => {
    expect(statutoryCapKindOf({ code: "x", name: "事假", statutoryKind: "sick" })).toBeNull();
    expect(statutoryCapKindOf({ code: "x", name: "特別假", statutoryKind: "personal" as never })).toBe("personal");
    expect(statutoryCapKindOf({ code: "x", name: "事假", statutoryKind: null })).toBe("personal");
  });
  it("排除留職停薪／留停／津貼；family／家庭日不算；事假＋家庭照顧 → 家庭照顧假", () => {
    expect(statutoryCapKindOf({ code: "x", name: "育嬰留職停薪" })).toBeNull();
    expect(statutoryCapKindOf({ code: "x", name: "育嬰津貼" })).toBeNull();
    expect(statutoryCapKindOf({ code: "family", name: "家庭日" })).toBeNull();
    expect(statutoryCapKindOf({ code: "x", name: "事假-家庭照顧" })).toBe("family_care");
  });
  it("7.5h 班請 7.5h＝整日；9h 班請 8h＝不是", () => {
    expect(isWholeDayLeave({ hours: 7.5, segments: [{ hours: 7.5 }] }, 7.5)).toBe(true);
    expect(isWholeDayLeave({ hours: 8, segments: [{ hours: 8 }] }, 9)).toBe(false);
  });
});

describe("法定額度（2026-12-11）：喪假依親屬關係、產檢、陪產", () => {
  it("喪假三項依 code／名稱判斷，超過只提示", () => {
    expect(statutoryCapKindOf({ code: "bereavement_8", name: "喪假（父母、養父母、繼父母、配偶）" })).toBe("bereavement_8");
    expect(statutoryCapKindOf({ code: "x", name: "喪假(曾祖父母)" })).toBe("bereavement_3");
    expect(statutoryCapKindOf({ code: "x", name: "喪假(子女)" })).toBe("bereavement_6");
    expect(statutoryCapKindOf({ code: "prenatal", name: "產檢假" })).toBe("prenatal");
    expect(statutoryCapKindOf({ code: "paternity", name: "陪產檢及陪產假" })).toBe("paternity");
    expect(statutoryCapLabel("bereavement_3", "2026-12-01")).toBe("法定喪假 3 日（依親屬關係）");
    expect(statutoryOverText("paternity", "2026-12-01")).toContain("法定陪產檢及陪產假 7 日");
  });

  it("沒有額度桶 → 以法定日數算剩餘", () => {
    const types = [{ id: "b6", code: "bereavement_6", name: "喪假（祖父母、子女、配偶之父母／養父母／繼父母）" }];
    const q = statutoryQuotaFor([], types, "b6", "2026-12-01", 8);
    expect(q).toMatchObject({ kind: "bereavement_6", capHours: 48, usedHours: 0, remainingHours: 48 });
  });
});
