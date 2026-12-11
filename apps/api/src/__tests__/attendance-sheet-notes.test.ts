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
  it("看不懂的舊欄名第一欄補「加班」前綴（表頭不再自己加）", () => {
    expect(modernizeOtTierLabels(["1.5h內", "其後", "—"])).toEqual(["加班1.5h內", "其後", "—"])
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
    expect(n.otTier2).toContain("平日 超過2小時 ×1.666667（1又2/3）")
    expect(n.otTier2).toContain("休息日 第3–8小時 ×1.666667（1又2/3）")
    expect(n.otTier2).toContain("例假若依休息日分段計價：第3–8小時 ×1.666667（1又2/3）")
    expect(n.otTier3).toContain("休息日 超過8小時 ×2.666667（2又2/3）")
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
  it("固定時薪制：三欄照段位切、寫「× 固定時薪」，不說沒有日別落在這一欄；三格說明寫時數 × 固定時薪", () => {
    const rules = parseRuleConfig({ ...DEFAULT_RULE_CONFIG, payroll: { ...DEFAULT_RULE_CONFIG.payroll, overtimeFlatHourly: 250 } })
    const n = sheetColumnNotes(rules)
    expect(n.otTier1).toContain("休息日 前2小時 × 固定時薪 250 元（不套倍率）")
    expect(n.otTier2).toContain("休息日 第3–8小時 × 固定時薪 250 元（不套倍率）")
    expect(n.otTier3).toContain("休息日 超過8小時 × 固定時薪 250 元（不套倍率）")
    expect(n.otTier3).not.toContain("沒有任何日別")
    expect(n.otPayTier2).toContain("× 固定時薪 250 元（不套倍率）")
    expect(n.otPayTier2).not.toContain("倍率加總")
  })
  it("整條轉補休：三欄都說明轉補休；加班費格說明不計入", () => {
    const rules = withOvertime(DEFAULT_RULE_CONFIG, {
      rules: DEFAULT_RULE_CONFIG.overtime.rules.map((r) => (r.when === "rest_day" ? { ...r, compTime: true } : r)),
    })
    const n = sheetColumnNotes(rules)
    expect(n.otTier1).toContain("休息日 前2小時 轉補休、不發現金")
    expect(n.otTier2).toContain("休息日 第3–8小時 轉補休、不發現金")
    expect(n.otTier3).toContain("休息日 超過8小時 轉補休、不發現金")
    expect(n.otPayTier1).toContain("休息日整天轉補休，不計入這一格")
  })
  it("國定假日沒有保底 → 不出現「0 小時」；加班時薪基數分有無設定時薪兩種", () => {
    const rules = withOvertime(DEFAULT_RULE_CONFIG, {
      rules: DEFAULT_RULE_CONFIG.overtime.rules.filter((r) => r.when !== "fixed_holiday"),
    })
    const n = sheetColumnNotes(rules)
    expect(n.otTier1).not.toMatch(/ 0 小時/)
    expect(n.otTier1).toContain("例假做不滿 8 小時以 8 小時計")
    expect(n.overtimeHourlyBase).toContain("有設定時薪＝時薪＋(計入加班基數的固定津貼")
    expect(n.overtimeHourlyBase).toContain("÷ 240")
  })
  it("月加班警示：預設 36／40／46，異常與月累計警示同一組門檻；不產生早退／國定假日欄說明", () => {
    const n = sheetColumnNotes(DEFAULT_RULE_CONFIG)
    expect(n.anomalies).toContain("月加班達 36／40／46 小時提醒")
    expect(n.monthlyAlert).toContain("累計達 36／40／46 小時")
    expect(Object.keys(n)).not.toContain("earlyLeave")
    expect(Object.keys(n)).not.toContain("holidayWork")
  })
  it("時薪制計薪口徑開啟 → 時數與基準時薪說明寫出午休整段、08:00 前計入、本俸 30 分捨去", () => {
    const rules = parseRuleConfig({
      ...DEFAULT_RULE_CONFIG,
      payroll: { ...DEFAULT_RULE_CONFIG.payroll, hourlyDailyRounding: { unitMinutes: 30, mode: "floor" } },
      attendance: { hourlyLunchDeductMode: "full_span_only", hourlyIgnoreFlexStartCutoff: true },
    })
    const n = sheetColumnNotes(rules)
    expect(n.workedHours).toContain("時薪制員工：午休只在整段跨過 12:00–13:00 時扣 60 分")
    expect(n.workedHours).toContain("08:00 前的打卡照實計入工時（午休照扣）")
    expect(n.hourlyWage).toContain("以 30 分為單位無條件捨去，每天最多 8 小時")
    expect(sheetColumnNotes(DEFAULT_RULE_CONFIG).workedHours).not.toContain("時薪制員工")
  })
})
