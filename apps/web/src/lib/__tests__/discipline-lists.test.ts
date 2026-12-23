import { describe, expect, it } from "vitest";
import { subcontractDisciplineOptions } from "../subcontract-discipline-options";
import { normalizeTechnicianDisciplines } from "../technician-disciplines";
import type { OptionItem } from "../option-lists-api";

const item = (label: string, isActive = true) => ({ key: label, label, isActive }) as unknown as OptionItem;

describe("下包專業科目下拉", () => {
  it("只列啟用的；這列已存的科目不在清單也保留", () => {
    const items = [item("測試甲"), item("測試乙", false)];
    expect(subcontractDisciplineOptions(items)).toEqual(["測試甲"]);
    expect(subcontractDisciplineOptions(items, "測試乙")).toEqual(["測試甲", "測試乙"]);
    expect(subcontractDisciplineOptions(items, "測試甲")).toEqual(["測試甲"]);
  });
});

describe("技師科別存檔檢查", () => {
  const many = (n: number) => Array.from({ length: n }, (_, i) => `科別${i + 1}`);
  it("可以 50 科，51 科擋下", () => {
    expect(normalizeTechnicianDisciplines(many(50))).toEqual({ value: many(50) });
    expect(normalizeTechnicianDisciplines(many(51))).toHaveProperty("error");
  });
  it("去空白；空白列、重複、超長、全空都擋", () => {
    expect(normalizeTechnicianDisciplines([" 甲 ", "乙"])).toEqual({ value: ["甲", "乙"] });
    for (const bad of [[], ["甲", " "], ["甲", "甲 "], ["字".repeat(41)]]) expect(normalizeTechnicianDisciplines(bad)).toHaveProperty("error");
  });
});
