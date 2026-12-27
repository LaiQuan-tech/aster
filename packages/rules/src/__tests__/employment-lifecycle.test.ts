import { describe, expect, it } from "vitest";
import {
  canonicalEmployeeStatus,
  candidateStatusAfterOffer,
  deriveEmploymentState,
  isActiveEmployeeStatus,
  isEmployeeActiveOn,
  isEmployedOn,
} from "../employment-lifecycle.js";

const TODAY = "2026-12-27";

describe("canonicalEmployeeStatus", () => {
  it("標準值與同義字收斂成 active/inactive", () => {
    expect(canonicalEmployeeStatus("active")).toBe("active");
    expect(canonicalEmployeeStatus(" Active ")).toBe("active");
    expect(canonicalEmployeeStatus("inactive")).toBe("inactive");
    expect(canonicalEmployeeStatus("terminated")).toBe("inactive");
    expect(canonicalEmployeeStatus("disabled")).toBe("inactive");
  });
  it("認不得的值回 null（寫入端擋下，不默默存）", () => {
    expect(canonicalEmployeeStatus("leave")).toBeNull();
    expect(canonicalEmployeeStatus("")).toBeNull();
    expect(canonicalEmployeeStatus(null)).toBeNull();
    expect(canonicalEmployeeStatus(undefined)).toBeNull();
  });
});

describe("isActiveEmployeeStatus（權限閘門）", () => {
  it("缺值視為 active；空字串與其他值都不是", () => {
    expect(isActiveEmployeeStatus("active")).toBe(true);
    expect(isActiveEmployeeStatus(null)).toBe(true);
    expect(isActiveEmployeeStatus(undefined)).toBe(true);
    expect(isActiveEmployeeStatus("")).toBe(false);
    expect(isActiveEmployeeStatus("inactive")).toBe(false);
    expect(isActiveEmployeeStatus("terminated")).toBe(false);
  });
});

describe("deriveEmploymentState", () => {
  it("在職／未到職／已排定離職（含離職當天）", () => {
    expect(deriveEmploymentState({ status: "active", hire_date: "2026-01-01" }, TODAY)).toBe("active");
    expect(deriveEmploymentState({ status: "active", hire_date: "2027-01-05" }, TODAY)).toBe("pre_hire");
    expect(
      deriveEmploymentState({ status: "active", hire_date: "2026-01-01", terminated_at: "2026-12-31" }, TODAY),
    ).toBe("leaving");
    expect(
      deriveEmploymentState({ status: "active", hire_date: "2026-01-01", terminated_at: TODAY }, TODAY),
    ).toBe("leaving");
  });
  it("離職日已過＝已離職，不論 status 還寫 active（HR 只填日期的舊資料）", () => {
    expect(
      deriveEmploymentState({ status: "active", hire_date: "2026-01-01", terminated_at: "2026-12-01" }, TODAY),
    ).toBe("terminated");
    expect(
      deriveEmploymentState({ status: "inactive", hire_date: "2026-01-01", terminated_at: "2026-12-01" }, TODAY),
    ).toBe("terminated");
  });
  it("停用但離職日未到／沒填＝已停用（交接期先收權限）", () => {
    expect(
      deriveEmploymentState({ status: "inactive", hire_date: "2026-01-01", terminated_at: "2026-12-31" }, TODAY),
    ).toBe("deactivated");
    expect(deriveEmploymentState({ status: "inactive", hire_date: "2026-01-01" }, TODAY)).toBe("deactivated");
    expect(deriveEmploymentState({ status: "terminated", hire_date: "2026-01-01" }, TODAY)).toBe("deactivated");
  });
  it("舊資料：沒 status／沒到職日視為在職；上一段任職的殘留離職日忽略", () => {
    expect(deriveEmploymentState({}, TODAY)).toBe("active");
    expect(deriveEmploymentState({ status: "", terminated_at: null }, TODAY)).toBe("active");
    expect(
      deriveEmploymentState({ status: "active", hire_date: "2026-06-01", terminated_at: "2025-12-31" }, TODAY),
    ).toBe("active");
  });
});

describe("isEmployeeActiveOn（顯示／選人）", () => {
  it("在職、已排定離職、未到職算；已停用、已離職不算", () => {
    expect(isEmployeeActiveOn({ status: "active" }, TODAY)).toBe(true);
    expect(isEmployeeActiveOn({ status: "active", terminated_at: "2026-12-31" }, TODAY)).toBe(true);
    expect(isEmployeeActiveOn({ status: "active", hire_date: "2027-01-05" }, TODAY)).toBe(true);
    expect(isEmployeeActiveOn({ status: "inactive" }, TODAY)).toBe(false);
    expect(isEmployeeActiveOn({ status: "active", terminated_at: "2026-12-01" }, TODAY)).toBe(false);
  });
});

describe("isEmployedOn（日期口徑，不看 status）", () => {
  it("到職日 ≤ 那天 ≤ 離職日；沒填到職日視為一直在職", () => {
    const e = { hire_date: "2026-03-01", terminated_at: "2026-09-30" };
    expect(isEmployedOn(e, "2026-02-28")).toBe(false);
    expect(isEmployedOn(e, "2026-03-01")).toBe(true);
    expect(isEmployedOn(e, "2026-09-30")).toBe(true);
    expect(isEmployedOn(e, "2026-10-01")).toBe(false);
    expect(isEmployedOn({}, "2020-01-01")).toBe(true);
  });
  it("上一段任職的殘留離職日不排除本段期間", () => {
    const rehired = { hire_date: "2026-06-01", terminated_at: "2025-12-31" };
    expect(isEmployedOn(rehired, "2026-06-01")).toBe(true);
    expect(isEmployedOn(rehired, "2026-05-31")).toBe(false);
  });
});

describe("candidateStatusAfterOffer（offer 是真相、candidate 是投影）", () => {
  it("送出→offered、接受→hired，只往前推", () => {
    expect(candidateStatusAfterOffer("interviewing", "sent")).toBe("offered");
    expect(candidateStatusAfterOffer("offered", "sent")).toBeNull();
    expect(candidateStatusAfterOffer("offered", "accepted")).toBe("hired");
    expect(candidateStatusAfterOffer("new", "accepted")).toBe("hired");
  });
  it("不倒退、不覆寫終局：draft/approved/declined 不動候選人，hired/rejected 不被改", () => {
    expect(candidateStatusAfterOffer("interviewing", "draft")).toBeNull();
    expect(candidateStatusAfterOffer("interviewing", "approved")).toBeNull();
    expect(candidateStatusAfterOffer("offered", "declined")).toBeNull();
    expect(candidateStatusAfterOffer("hired", "sent")).toBeNull();
    expect(candidateStatusAfterOffer("rejected", "accepted")).toBeNull();
  });
});
