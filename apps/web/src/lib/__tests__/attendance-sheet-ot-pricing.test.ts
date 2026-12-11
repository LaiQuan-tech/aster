import { describe, it, expect } from "vitest";
import { mergeDayPatch, type SheetDayPatchResult, type SheetDayView } from "../attendance-sheets-api";

/** 例假「依休息日分段計價」說明（2026-12-10）：PATCH day 不回說明，分欄沒變才沿用。假資料。 */
const day: SheetDayView = {
  date: "2026-11-08",
  weekday: 0,
  dayType: "regular_leave",
  firstIn: null,
  lastOut: null,
  workedMinutes: 330,
  lateMinutes: 0,
  earlyLeaveMinutes: 0,
  outingMinutes: 0,
  leaveMinutes: 0,
  leaveSummary: null,
  wfh: false,
  overtime: {
    computed: 480,
    override: null,
    overrideReason: null,
    effective: 480,
    tier1: 120,
    tier2: 210,
    tier3: 0,
    beyondCap: 0,
    pricing: { basis: "alternative", label: "依休息日分段計價" },
  },
  content: null,
  outingNote: null,
  projectId: null,
  projectName: null,
  note: null,
  anomalyAck: null,
  anomalies: [],
};

const patch = (over: Partial<SheetDayPatchResult>): SheetDayPatchResult => ({
  date: day.date,
  overtimeMinutesComputed: 480,
  overtimeMinutesOverride: null,
  overrideReason: null,
  otTier1: 120,
  otTier2: 210,
  otTier3: 0,
  content: "備註",
  outingNote: null,
  projectId: null,
  note: null,
  anomalyAck: null,
  anomalies: [],
  ...over,
});

describe("mergeDayPatch — 計價基準說明", () => {
  it("舊草稿只改備註：API 回即時分欄＋說明 → 畫面維持 2h／3.5h 與「依休息日分段計價」", () => {
    const merged = mergeDayPatch(day, patch({ otPricing: { basis: "alternative", label: "依休息日分段計價" } }));
    expect([merged.overtime.tier1, merged.overtime.tier2, merged.overtime.tier3]).toEqual([120, 210, 0]);
    expect(merged.overtime.pricing).toEqual({ basis: "alternative", label: "依休息日分段計價" });
  });
  it("API 回 otPricing: null（這天沒有取高者比較）→ 拿掉說明", () => {
    expect(mergeDayPatch(day, patch({ otPricing: null })).overtime.pricing).toBeUndefined();
  });
  it("覆寫後 API 回新說明 → 換成新說明（分欄改變也不拿掉）", () => {
    const merged = mergeDayPatch(
      day,
      patch({ overtimeMinutesOverride: 240, overrideReason: "r", otTier1: 480, otTier2: 0, otPricing: { basis: "statutory", label: "例假：給一日工資" } }),
    );
    expect(merged.overtime.pricing).toEqual({ basis: "statutory", label: "例假：給一日工資" });
  });
  it("舊版 API（沒帶 otPricing）只改備註、分欄沒變 → 沿用「依休息日分段計價」", () => {
    expect(mergeDayPatch(day, patch({})).overtime.pricing).toEqual({ basis: "alternative", label: "依休息日分段計價" });
  });
  it("舊版 API（沒帶 otPricing）覆寫使分欄改變 → 先拿掉說明（重新 GET 才帶回正確的）", () => {
    const merged = mergeDayPatch(day, patch({ overtimeMinutesOverride: 240, overrideReason: "r", otTier1: 480, otTier2: 0 }));
    expect(merged.overtime.tier1).toBe(480);
    expect(merged.overtime.pricing).toBeUndefined();
  });
});
