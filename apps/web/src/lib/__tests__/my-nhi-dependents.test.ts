import { describe, expect, it } from "vitest";
import {
  buildMyNhiDependentBody,
  myNhiEnrollmentLabel,
  myNhiSummary,
} from "../my-nhi-dependents";

describe("buildMyNhiDependentBody", () => {
  it("姓名必填、退保日不可早於加保日", () => {
    expect(buildMyNhiDependentBody({ name: " ", relationship: "", idNumber: "", enrolledFrom: "", enrolledTo: "" })).toEqual({
      ok: false,
      error: "請輸入眷屬姓名",
    });
    expect(
      buildMyNhiDependentBody({ name: "假眷屬", relationship: "子", idNumber: "", enrolledFrom: "2030-10-15", enrolledTo: "2030-10-01" }),
    ).toEqual({ ok: false, error: "退保日不可早於加保日" });
  });
  it("正常：帶關係與加保日、留空欄位不送", () => {
    const built = buildMyNhiDependentBody({
      name: " 假眷屬 ",
      relationship: "配偶",
      idNumber: "",
      enrolledFrom: "2030-10-15",
      enrolledTo: "",
    });
    expect(built).toEqual({
      ok: true,
      body: { name: "假眷屬", relationship: "配偶", idNumber: undefined, insured: true, enrolledFrom: "2030-10-15", enrolledTo: undefined },
    });
  });
});

describe("myNhiSummary／myNhiEnrollmentLabel", () => {
  it("依明細：顯示本月口數與上限說明", () => {
    expect(myNhiSummary({ detailCount: 2, effective: 2, billable: 2, override: null, overrideActive: false })).toContain("計 2 口");
    expect(myNhiSummary({ detailCount: 5, effective: 5, billable: 3, override: null, overrideActive: false })).toContain("上限 3 口");
  });
  it("直接輸入人數蓋掉明細時明示洽人資", () => {
    expect(myNhiSummary({ detailCount: 1, effective: 0, billable: 0, override: 0, overrideActive: true })).toContain("洽人資");
  });
  it("日期標籤", () => {
    expect(myNhiEnrollmentLabel({ insured: true, enrolled_from: "2030-10-15", enrolled_to: null })).toBe("2030-10-15 加保");
    expect(myNhiEnrollmentLabel({ insured: true, enrolled_from: null, enrolled_to: "2030-10-31" })).toBe("加保中，2030-10-31 退保");
    expect(myNhiEnrollmentLabel({ insured: false, enrolled_from: null, enrolled_to: null })).toContain("未投保");
  });
});
