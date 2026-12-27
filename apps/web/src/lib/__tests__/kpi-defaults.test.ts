import { describe, expect, it } from "vitest";
import { defaultReviewerOf, newItemKey } from "../kpi-defaults";

const DEPTS = [
  { id: "top", parent_id: null, manager_emp_ids: ["boss"] },
  { id: "design", parent_id: "top", manager_emp_ids: ["lead", "head"] },
  { id: "empty", parent_id: "design", manager_emp_ids: [] },
  { id: "loop", parent_id: "loop", manager_emp_ids: [] },
];
const active = (id: string) => id !== "gone";

describe("考核者預設部門主管", () => {
  it.each([
    ["一般員工 → 第 1 位主管", "e1", "design", "lead"],
    ["主管自己 → 下一位主管", "lead", "design", "head"],
    ["部門沒主管 → 上層單位", "e2", "empty", "lead"],
    ["最上層主管自己 → 沒有", "boss", "top", null],
    ["沒有部門 → 沒有", "e3", null, null],
    ["單位設定繞圈不會卡住", "e4", "loop", null],
  ])("%s", (_n, id, dept_id, expected) => expect(defaultReviewerOf({ id, dept_id }, DEPTS, active)).toBe(expected));
  it("主管已離職 → 跳過", () => {
    expect(defaultReviewerOf({ id: "e", dept_id: "d" }, [{ id: "d", parent_id: null, manager_emp_ids: ["gone", "lead"] }], active)).toBe("lead");
  });
});

it("新項目代碼不重複", () => {
  expect(newItemKey(() => "12345678-abcd-0000-0000-000000000000")).toBe("item_12345678abcd");
  expect(new Set(Array.from({ length: 200 }, () => newItemKey())).size).toBe(200);
});
