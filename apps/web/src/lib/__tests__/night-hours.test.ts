import { describe, expect, it } from "vitest";
import { isNightHours } from "../leave-hours";

describe("班別「夜班」標籤依時段判斷", () => {
  it.each([
    ["09:00:00", "18:00:00", false],
    ["14:00", "22:00", false], // 剛好到 22:00 不算
    ["06:00", "15:00", false],
    ["14:00", "22:30", true],
    ["05:30", "14:00", true],
    ["22:00", "06:00", true], // 跨日
    ["00:00", "08:00", true],
    ["", "18:00", false],
  ])("%s–%s → %s", (a, b, night) => expect(isNightHours(a, b)).toBe(night));
});
