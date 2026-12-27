import { describe, expect, it } from "vitest";
import { nextRotation, type RosterDay } from "../duty-rotation";

const days = (ids: string, batch: string | null, start = 1, month = "2026-11"): RosterDay[] =>
  [...ids].map((employee_id, i) => ({ employee_id, batch_id: batch, work_date: `${month}-${String(start + i).padStart(2, "0")}` }));
const all = () => true;

describe("值日輪播：接續上次", () => {
  it("沒有過去的排班 → 空白", () => expect(nextRotation([], all)).toEqual({ participants: [], startEmpId: "" }));
  it("照上次順序，從下一位開始", () => {
    expect(nextRotation(days("CABCABCA", "b1"), all)).toEqual({ participants: ["C", "A", "B"], startEmpId: "B" });
  });
  it("中間換過一天人：順序與下一位不受影響，代班的人不會被加進名單", () => {
    expect(nextRotation(days("ABCDABXDABCD", "b1"), all)).toEqual({ participants: ["A", "B", "C", "D"], startEmpId: "A" });
    expect(nextRotation(days("ABCDABCDABDC", "b1"), all).startEmpId).toBe("A");
  });
  it("只看最近一次產生的那批；單日指派不算", () => {
    const rows = [...days("ABAB", "old", 1, "2026-10"), ...days("CDEC", "new"), ...days("Z", "single", 20)];
    expect(nextRotation(rows, all)).toEqual({ participants: ["C", "D", "E"], startEmpId: "D" });
  });
  it("離職的人拿掉；輪到的下一位離職就換再下一位", () => {
    expect(nextRotation(days("ABCDABCD", "b1"), (id) => id !== "A")).toEqual({ participants: ["B", "C", "D"], startEmpId: "B" });
    expect(nextRotation(days("ABAB", "b1"), () => false)).toEqual({ participants: [], startEmpId: "" });
  });
  it("天數比人數少（沒輪滿兩圈）→ 照出現順序", () => {
    expect(nextRotation(days("ABCDA", "b1"), all)).toEqual({ participants: ["A", "B", "C", "D"], startEmpId: "B" });
  });
});
