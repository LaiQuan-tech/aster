import { describe, expect, it } from "vitest"
import { parseRuleConfig, type RuleConfig } from "@hr/rules"
import { DEFAULT_RULE_CONFIG, LEGACY_RULE_CONFIG_2026_09 } from "../lib/default-rule-config.js"
import { modernizeOtTierLabels, otTierLabelsFor, sheetColumnNotes } from "../services/attendance-sheet-notes.js"

/** 月表欄名與表頭說明（2026-12-11）：文字依規則參數產生，不寫死。 */

const withOvertime = (rules: RuleConfig, patch: Partial<RuleConfig["overtime"]>): RuleConfig =>
  parseRuleConfig({ ...rules, overtime: { ...rules.overtime, ...patch } })

describe("otTierLabelsFor — 加班三欄欄名依段位產生", () => {
  it("預設規則（2h／8h）→ 前2小時／超過2小時／超過8小時", () => {
    expect(otTierLabelsFor(DEFAULT_RULE_CONFIG)).toEqual(["前2小時", "超過2小時", "超過8小時"])
    expect(otTierLabelsFor(LEGACY_RULE_CONFIG_2026_09)).toEqual(["前2小時", "超過2小時", "超過8小時"])
  })
  it("段位 3h／9h → 前3小時／超過3小時／超過9小時；兩段 → 第三欄「—」；沒有 tiers → 加班／—／—", () => {
    const rules = (tiers: { uptoHours?: number; multiplier: number }[] | undefined): RuleConfig =>
      withOvertime(DEFAULT_RULE_CONFIG, {
        rules: [{ when: "weekday_ot", multiplier: 1.334, ...(tiers ? { tiers } : {}) }] as RuleConfig["overtime"]["rules"],
      })
    expect(otTierLabelsFor(rules([{ uptoHours: 3, multiplier: 1.334 }, { uptoHours: 9, multiplier: 1.666667 }, { multiplier: 2.666667 }]))).toEqual([
      "前3小時",
      "超過3小時",
      "超過9小時",
    ])
    expect(otTierLabelsFor(rules([{ uptoHours: 2, multiplier: 1.334 }, { multiplier: 1.666667 }]))).toEqual(["前2小時", "超過2小時", "—"])
    expect(otTierLabelsFor(rules(undefined))).toEqual(["加班", "—", "—"])
  })
  it("舊快照欄名 ≤2h／3-8h／9-12h → 前2小時／超過2小時／超過8小時", () => {
    expect(modernizeOtTierLabels(["≤2h", "3-8h", "9-12h"])).toEqual(["前2小時", "超過2小時", "超過8小時"])
    expect(modernizeOtTierLabels(["前2小時", "超過2小時", "超過8小時"])).toEqual(["前2小時", "超過2小時", "超過8小時"])
    expect(modernizeOtTierLabels(undefined)).toBeUndefined()
  })
})

describe("sheetColumnNotes — 依規則參數產生說明", () => {
  it("新預設：照分鐘、勾選晚餐扣 60、×1.334／×1.667、例假取高者、月上限 40", () => {
    const n = sheetColumnNotes(DEFAULT_RULE_CONFIG)
    expect(n.otTier1).toContain("前2小時：當天加班的第一段（每日各自計算，不跨日累計）")
    expect(n.otTier1).toContain("平日 前2小時 ×1.334")
    expect(n.otTier1).toContain("國定假日／特休出勤 前8小時 ×1")
    expect(n.otTier1).toContain("照分鐘計")
    expect(n.otTier1).toContain("有勾選晚餐才扣 60 分")
    expect(n.otTier1).toContain("依休息日分段計價")
    expect(n.otTier2).toContain("平日 超過2小時 ×1.667")
    expect(n.otTier2).toContain("休息日 第3–8小時 ×1.667")
    expect(n.otTier2).toContain("例假若依休息日分段計價：第3–8小時 ×1.667")
    expect(n.otTier3).toContain("休息日 超過8小時 ×2.667")
    expect(n.workedHours).toContain("12:00–13:00")
    expect(n.workedHours).toContain("彈性上班 08:00–10:00")
    expect(n.beyondCap).toContain("月加班上限 40 小時")
    expect(n.otPayTier3).toContain("尾差放在這一格")
    expect(n.hourlyWage).toContain("本薪 ÷ 240")
  })
  it("舊預設：30 分無條件捨去、自動扣晚餐 30 分；國定假日 ×1", () => {
    const n = sheetColumnNotes(LEGACY_RULE_CONFIG_2026_09)
    expect(n.otTier1).toContain("以 30 分為單位無條件捨去，未滿 30 分不計")
    expect(n.otTier1).toContain("延長工時超過 180 分自動扣晚餐 30 分")
    expect(n.dinner).toBe("晚餐：延長工時超過 180 分自動扣晚餐 30 分（從加班分鐘扣）。")
  })
  it("例假 statutory、國定假日 max_weekday → 說明跟著換", () => {
    const n = sheetColumnNotes(withOvertime(DEFAULT_RULE_CONFIG, { regularLeavePay: "statutory", fixedHolidayPay: "max_weekday" }))
    expect(n.otTier1).not.toContain("依休息日分段計價")
    expect(n.otTier1).toContain("依平日加班分段計價")
    expect(n.otTier2).toContain("國定假日若依平日加班分段計價")
  })
})
