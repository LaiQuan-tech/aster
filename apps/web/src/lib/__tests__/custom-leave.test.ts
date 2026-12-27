import { describe, expect, it } from "vitest";
import {
  EMPTY_CUSTOM_LEAVE_DRAFT,
  appliesToLabel,
  customLeaveBodyOf,
  customLeaveDraftProblem,
  essLeaveOptionSuffix,
  leaveOriginLabel,
  leaveTypeColor,
  quotaLabel,
} from "../custom-leave";
import { leavePayRateLabel, leaveSummaryAmountLabel, leaveSummaryOf } from "../leave-summary";

describe("公司自訂假別顯示文字", () => {
  it("公司／法定標籤與顏色區分", () => {
    expect(leaveOriginLabel({ isCustom: true })).toBe("公司假別");
    expect(leaveOriginLabel({ isCustom: false })).toBe("法定假別");
    expect(leaveTypeColor({ isCustom: true, color: "#1668c2" })).toBe("#1668c2");
    expect(leaveTypeColor({ isCustom: true })).toBe("#ef7d22");
    expect(leaveTypeColor({ isCustom: false })).toBe("#7c3aed");
  });
  it("額度與適用對象文字", () => {
    expect(quotaLabel({ quotaPeriod: "year", quotaDays: 3 })).toBe("每年 3 天");
    expect(quotaLabel({})).toBe("不限額");
    expect(appliesToLabel({ appliesTo: "departments", departmentIds: ["a", "b"] })).toBe("指定部門（2 個）");
    expect(appliesToLabel({})).toBe("全公司");
    expect(essLeaveOptionSuffix({ isCustom: true, requiresAttachment: true })).toBe("（公司假別・需憑證）");
    expect(essLeaveOptionSuffix({ isCustom: false })).toBe("");
  });
});

describe("管理頁草稿", () => {
  it("額度只填一半、適用名單空 → 擋；法定假別不驗", () => {
    expect(customLeaveDraftProblem({ ...EMPTY_CUSTOM_LEAVE_DRAFT, quotaPeriod: "year" }, false)).toContain("額度");
    expect(customLeaveDraftProblem({ ...EMPTY_CUSTOM_LEAVE_DRAFT, appliesTo: "employees" }, false)).toContain("指定員工");
    expect(customLeaveDraftProblem({ ...EMPTY_CUSTOM_LEAVE_DRAFT, quotaPeriod: "year" }, true)).toBeNull();
    expect(customLeaveDraftProblem({ ...EMPTY_CUSTOM_LEAVE_DRAFT, quotaPeriod: "month", quotaDays: "0.5" }, false)).toBeNull();
  });
  it("法定假別 body 清空額度與適用對象，只留顏色說明", () => {
    const body = customLeaveBodyOf(
      { ...EMPTY_CUSTOM_LEAVE_DRAFT, quotaPeriod: "year", quotaDays: "3", appliesTo: "employees", employeeIds: ["e1"], note: " 說明 " },
      true,
    );
    expect(body).toMatchObject({ quotaPeriod: null, quotaDays: null, appliesTo: "all", employeeIds: [], note: "說明" });
  });
});

describe("薪資逐假別彙總顯示", () => {
  const money = (v: number) => String(v);
  it("舊薪資單沒有 leaveSummary → 空陣列", () => {
    expect(leaveSummaryOf({})).toEqual([]);
    expect(leaveSummaryOf(null)).toEqual([]);
  });
  it("全薪／半薪扣款／時薪給薪文字", () => {
    const entries = leaveSummaryOf({
      leaveSummary: [
        { code: "birthday", name: "生日假", minutes: 480, hours: 8, days: 1, deductRates: [0], deduction: 0, paidAmount: 0 },
        { code: "volunteer", name: "志工假", minutes: 240, hours: 4, days: 0.5, deductRates: [0.5], deduction: 400, paidAmount: 0 },
        { code: "pet", name: "寵物假", minutes: 480, hours: 8, days: 1, deductRates: [0.3], deduction: 0, paidAmount: 1120 },
      ],
    });
    expect(entries.map((e) => leavePayRateLabel(e))).toEqual(["全薪", "半薪", "扣薪 30%"]);
    expect(entries.map((e) => leaveSummaryAmountLabel(e, money))).toEqual(["全薪不扣款", "扣款 400", "給薪 1120"]);
  });
});
