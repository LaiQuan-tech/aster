import { describe, expect, it } from "vitest";
import type { EmployeeProfile } from "../admin-api";
import { isForeignNationality, mydataSaveBody, mydataValuesFrom, visibleMydataFields, withMydataChange } from "../mydata-fields";

/** 全部是假值。 */
const profile = (over: Partial<EmployeeProfile> = {}) => ({ first_name: "測", last_name: "試", line_user_id: "U-test", ...over }) as EmployeeProfile;
const keys = (p: EmployeeProfile) => {
  const v = mydataValuesFrom(p);
  return visibleMydataFields("basic", v, v).map((f) => f.key);
};

describe("mydata-fields", () => {
  it("姓、名、LINE User ID 不顯示也不送（資料庫既有值不會被動到）", () => {
    const v = mydataValuesFrom(profile({ phone: "0900000000" }));
    const body = mydataSaveBody(v);
    for (const k of ["firstName", "lastName", "lineUserId"]) expect(body).not.toHaveProperty(k);
    expect(body).toMatchObject({ phone: "0900000000", address: null });
  });

  it("第 2/3 組證件與入境時間：本國或沒填國籍不顯示，外籍全顯示，有值只顯示那一組", () => {
    expect(keys(profile())).not.toContain("idType2");
    expect(keys(profile({ nationality: "中華民國" }))).not.toContain("entryDate");
    expect(keys(profile({ nationality: "越南" }))).toEqual(expect.arrayContaining(["idType2", "idNumber3", "entryDate"]));
    const some = keys(profile({ id_number2: "TEST-2" }));
    expect(some).toEqual(expect.arrayContaining(["idType2", "idNumber2", "idExpiry2"]));
    expect(some).not.toContain("idType3");
    expect(some).not.toContain("entryDate");
  });

  it("隱藏的欄位存檔照原值送，不會被清掉", () => {
    const loaded = mydataValuesFrom(profile({ nationality: "越南", id_number3: "TEST-3", entry_date: "2025-01-01" }));
    const changed = withMydataChange(loaded, loaded, "nationality", "台灣");
    expect(mydataSaveBody(changed)).toMatchObject({ idNumber3: "TEST-3", entryDate: "2025-01-01" });
    const cleared = withMydataChange(changed, loaded, "idNumber3", "");
    expect(visibleMydataFields("basic", cleared, loaded).map((f) => f.key)).toContain("idNumber3");
  });

  it("isForeignNationality", () => {
    for (const n of ["", " ", "台灣", "臺灣", "中華民國（台灣）", "Taiwan", "ROC", "R.O.C."]) expect(isForeignNationality(n)).toBe(false);
    for (const n of ["印尼", "Vietnam", "日本"]) expect(isForeignNationality(n)).toBe(true);
  });

  it("性別由證號帶出；已存的值與自己改的不覆蓋", () => {
    const blank = mydataValuesFrom(null);
    const a = withMydataChange(blank, blank, "idNumber", "A100000000");
    expect(a.gender).toBe("男");
    expect(withMydataChange(a, blank, "idNumber", "A200000000").gender).toBe("女");
    const own = withMydataChange(a, blank, "gender", "其他");
    expect(withMydataChange(own, blank, "idNumber", "A200000000").gender).toBe("其他");
    const saved = mydataValuesFrom(profile({ gender: "女" }));
    expect(withMydataChange(saved, saved, "idNumber", "A100000000").gender).toBe("女");
  });
});
