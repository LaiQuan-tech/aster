/** 「有資料才顯示」共用判斷（lib/visible-columns）。假資料。 */
import { describe, expect, it } from "vitest";
import { blankIfEmpty, columnHasData, hasCount, hasValue, joinPresent, visibleColumns } from "../visible-columns";

describe("hasValue", () => {
  it("null／undefined／空白字串／佔位符／空陣列＝沒值", () => {
    for (const v of [null, undefined, "", "   ", "—", " - ", "–", "－", [], [null, ""], Number.NaN]) {
      expect(hasValue(v)).toBe(false);
    }
  });
  it("文字、數字（含 0）、布林、物件＝有值", () => {
    for (const v of ["業務部", "0", 0, 12.5, false, true, ["a"], { a: 1 }]) {
      expect(hasValue(v)).toBe(true);
    }
  });
});

describe("hasCount", () => {
  it("只有正數算有", () => {
    expect(hasCount(1)).toBe(true);
    expect(hasCount(3)).toBe(true);
    expect(hasCount(0)).toBe(false);
    expect(hasCount(-1)).toBe(false);
    expect(hasCount(null)).toBe(false);
    expect(hasCount(undefined)).toBe(false);
    expect(hasCount(Number.NaN)).toBe(false);
  });
});

type Row = { dept: string | null; note?: string; attachments: number };
const rows: Row[] = [
  { dept: null, note: "", attachments: 0 },
  { dept: "設計部", note: "—", attachments: 0 },
  { dept: null, attachments: 2 },
];

describe("columnHasData／visibleColumns", () => {
  it("至少一列有值才顯示整欄", () => {
    expect(columnHasData(rows, (r) => r.dept)).toBe(true);
    expect(columnHasData(rows, (r) => r.note)).toBe(false);
    expect(columnHasData([], (r: Row) => r.dept)).toBe(false);
  });
  it("一次判斷多欄", () => {
    expect(
      visibleColumns(rows, {
        dept: (r) => r.dept,
        note: (r) => r.note,
        attachments: (r) => (hasCount(r.attachments) ? true : null),
      }),
    ).toEqual({ dept: true, note: false, attachments: true });
    expect(visibleColumns(rows.slice(0, 2), { attachments: (r) => (hasCount(r.attachments) ? true : null) })).toEqual({
      attachments: false,
    });
  });
});

describe("blankIfEmpty", () => {
  it("沒值留白、不畫「—」", () => {
    expect(blankIfEmpty(null)).toBe("");
    expect(blankIfEmpty("—")).toBe("");
    expect(blankIfEmpty("  備註 ")).toBe("備註");
  });
});

describe("joinPresent（人才庫候選人資訊行）", () => {
  const RESUME = { link: "履歷" };
  const noSeparatorProblems = (parts: unknown[]) => {
    expect(parts[0]).not.toBe("｜");
    expect(parts[parts.length - 1]).not.toBe("｜");
    parts.forEach((part, index) => {
      if (index > 0) expect(part === "｜" && parts[index - 1] === "｜").toBe(false);
    });
  };
  it("職缺／電話／來源都空、只有履歷 → 不會以「｜」開頭", () => {
    const parts = joinPresent(["", null, "  ", RESUME], "｜");
    expect(parts).toEqual([RESUME]);
  });
  it("中間有空項目也不會出現連續分隔線", () => {
    const parts = joinPresent(["工程師", null, "104", "", RESUME], "｜");
    expect(parts).toEqual(["工程師", "｜", "104", "｜", RESUME]);
    noSeparatorProblems(parts);
  });
  it("最後一項空 → 不會以「｜」結尾；false（cond && x）視為沒值", () => {
    const parts = joinPresent(["工程師", "0900-000-000", false, null], "｜");
    expect(parts).toEqual(["工程師", "｜", "0900-000-000"]);
    noSeparatorProblems(parts);
  });
  it("全空 → 空陣列", () => {
    expect(joinPresent([null, undefined, "", "—", false], "｜")).toEqual([]);
  });
});
