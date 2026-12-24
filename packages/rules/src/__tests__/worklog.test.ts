import { describe, expect, it } from "vitest"
import { isWorklogModuleEnabled, isWorklogNotificationsEnabled, sortWorklogPrompts, promptActionLabel, promptActions, promptMessage, promptTitle, type WorklogPrompt } from "../worklog"

const base: WorklogPrompt = { kind: "daily_today", dates: ["2030-03-04"], weekStart: null, mustChoose: false }

describe("worklog prompt helpers", () => {
  it("一般提醒給「現在填寫」「稍後」", () => {
    expect(promptActions(base)).toEqual(["fill_now", "later"])
    expect(promptActions({ ...base, kind: "weekly_monday", dates: [], weekStart: "2030-03-04" })).toEqual(["fill_now", "later"])
  })

  it("最後機會（mustChoose）只給「現在填寫」「至主管辦公室」", () => {
    expect(promptActions({ ...base, kind: "daily_last_chance", mustChoose: true })).toEqual(["fill_now", "office"])
    expect(promptActions({ kind: "weekly_last_chance", dates: [], weekStart: "2030-03-04", mustChoose: true })).toEqual([
      "fill_now",
      "office",
    ])
  })

  it("按鈕標籤", () => {
    expect(promptActionLabel("fill_now")).toBe("現在填寫")
    expect(promptActionLabel("later")).toBe("稍後")
    expect(promptActionLabel("office")).toBe("明早至主管辦公室填寫")
  })

  it("每種 kind 都有標題與內文，日期轉成 M/D 由舊到新", () => {
    const kinds = ["daily_today", "daily_overdue", "daily_last_chance", "weekly_monday", "weekly_last_chance"] as const
    for (const kind of kinds) {
      const p = { ...base, kind }
      expect(promptTitle(p).length).toBeGreaterThan(0)
      expect(promptMessage(p).length).toBeGreaterThan(0)
    }
    expect(promptMessage({ ...base, kind: "daily_overdue", dates: ["2030-03-05", "2030-03-04"] })).toContain("3/4、3/5")
    expect(promptMessage({ ...base, kind: "daily_last_chance", dates: [], mustChoose: true })).toContain("主管辦公室")
  })
})

describe("isWorklogNotificationsEnabled（預設暫停）", () => {
  it("只有明確 true 才開", () => {
    for (const f of [null, {}, { worklog: null }, { worklog: [] }, { worklog: {} }, { worklog: { notificationsEnabled: "true" } }, { adminModules: { worklog: true } }]) {
      expect(isWorklogNotificationsEnabled(f)).toBe(false)
    }
    expect(isWorklogNotificationsEnabled({ worklog: { notificationsEnabled: true } })).toBe(true)
  })
})

describe("isWorklogModuleEnabled（程式預設開）", () => {
  it("沒設定／格式不對 → 開；只有明確 false 才關", () => {
    expect(isWorklogModuleEnabled(null)).toBe(true)
    expect(isWorklogModuleEnabled({})).toBe(true)
    expect(isWorklogModuleEnabled({ adminModules: { vehicles: true } })).toBe(true)
    expect(isWorklogModuleEnabled({ adminModules: { worklog: true } })).toBe(true)
    expect(isWorklogModuleEnabled({ adminModules: [] })).toBe(true)
    expect(isWorklogModuleEnabled({ adminModules: { worklog: false } })).toBe(false)
  })
})

describe("sortWorklogPrompts", () => {
  it("last_chance 在前，其餘 weekly_monday → daily_today", () => {
    const p = (kind: WorklogPrompt["kind"], mustChoose = false): WorklogPrompt => ({ kind, dates: [], weekStart: null, mustChoose })
    expect(sortWorklogPrompts([p("daily_today"), p("weekly_monday")]).map((x) => x.kind)).toEqual(["weekly_monday", "daily_today"])
    expect(
      sortWorklogPrompts([p("daily_today"), p("weekly_last_chance", true), p("daily_last_chance", true)]).map((x) => x.kind),
    ).toEqual(["daily_last_chance", "weekly_last_chance", "daily_today"])
  })
})
