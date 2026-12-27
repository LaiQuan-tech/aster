import { describe, expect, it } from "vitest";
import type { Candidate, JobRequisition, Offer } from "../admin-api";
import { convertedEmployee, draftFromOffer, employmentTypeFromRequisition, offerToEmployeeHref, sameNameEmployees } from "../offer-to-employee";

/** 全部是假值。 */
const offer = { id: "o-1", candidate_id: "c-1", salary: "42000", start_date: "2026-08-01", status: "accepted", note: null } as Offer;
const candidate = { id: "c-1", name: " 測試人選 ", email: "New@Example.test", requisition_id: "r-1" } as Candidate;
const requisition = { id: "r-1", dept_id: "d-1", employment_type: "part_time" } as JobRequisition;
const emp = (id: string, name: string, email: string | null, hire_date: string | null) => ({ id, name, email, hire_date });

describe("offer-to-employee", () => {
  it("網址只帶錄用單 id，不含姓名與 Email", () => {
    expect(offerToEmployeeHref("o-1")).toBe("/admin/employees?fromOffer=o-1");
  });

  it("帶入姓名、Email、到職日、部門、身分類別；不含核薪", () => {
    const d = draftFromOffer(offer, candidate, requisition);
    expect(d).toEqual({ name: "測試人選", email: "New@Example.test", hireDate: "2026-08-01", deptId: "d-1", employmentType: "parttime" });
    expect(JSON.stringify(d)).not.toContain("42000");
    expect(draftFromOffer({ ...offer, start_date: null }, { ...candidate, email: null }, null)).toMatchObject({ email: "", hireDate: "", deptId: "", employmentType: "regular" });
  });

  it("身分類別對照", () => {
    expect(employmentTypeFromRequisition("contract")).toBe("contract");
    expect(employmentTypeFromRequisition("intern")).toBe("intern");
    expect(employmentTypeFromRequisition("unknown")).toBe("regular");
  });

  it("已轉過：Email 相同（不分大小寫）或姓名＋到職日相同", () => {
    const d = draftFromOffer(offer, candidate, requisition);
    expect(convertedEmployee(d, [emp("e1", "別人", "new@example.test", null)])?.id).toBe("e1");
    expect(convertedEmployee(d, [emp("e2", "測試人選", "other@example.test", "2026-08-01")])?.id).toBe("e2");
    expect(convertedEmployee(d, [emp("e3", "測試人選", null, "2020-01-01"), emp("e4", "別人", null, "2026-08-01")])).toBeNull();
    expect(convertedEmployee({ name: "", email: "", hireDate: "" }, [emp("e5", "", null, null)])).toBeNull();
  });

  it("只有同名 → 列出來提醒", () => {
    expect(sameNameEmployees("測試 人選", [emp("e3", "測試人選", null, null), emp("e4", "別人", null, null)]).map((e) => e.id)).toEqual(["e3"]);
  });
});
