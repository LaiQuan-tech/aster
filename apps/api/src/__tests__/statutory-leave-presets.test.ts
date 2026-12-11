import { describe, expect, it } from "vitest"

import {
  STATUTORY_LEAVE_PRESETS,
  auditDeductRates,
  deductRatesForEmployee,
  isMaternityLeaveType,
  planStatutoryPresets,
  presetRowsToInsert,
  underSixMonths,
} from "../services/statutory-leave-presets.js"
import { statutoryCapDays, statutoryCapKindOf, statutoryCapLabel } from "../services/statutory-leave-cap.js"

// 假資料：與正式租戶目前的五種假別同形（code／名稱／扣薪比例），id 為假值。
const EXISTING = [
  { id: "t-sick", code: "sick", name: "病假", paid: true, deduct_rate: "0.50" },
  { id: "t-personal", code: "personal", name: "事假", paid: false, deduct_rate: "1.00" },
  { id: "t-annual", code: "annual", name: "特休", paid: true, deduct_rate: "0.00" },
  { id: "t-parental", code: "parental", name: "育嬰假", paid: false, deduct_rate: "1.00" },
  { id: "t-menstrual", code: "menstrual", name: "生理假", paid: true, deduct_rate: "0.50" },
]

describe("一鍵補齊法定假別：預覽與冪等", () => {
  it("既有五種視為已存在，其餘法定假別列為將新增", () => {
    const plan = planStatutoryPresets(EXISTING)
    const toAdd = plan.filter((i) => i.existing == null).map((i) => i.code)
    expect(toAdd).toEqual([
      "family_care",
      "marriage",
      "bereavement_8",
      "bereavement_6",
      "bereavement_3",
      "official",
      "occupational_injury",
      "maternity",
      "miscarriage_4w",
      "miscarriage_short",
      "pregnancy_rest",
      "prenatal",
      "paternity",
    ])
    expect(plan.find((i) => i.code === "parental")?.existing?.id).toBe("t-parental")
  })

  it("新增後再按一次不會再新增（冪等）", () => {
    const rows = presetRowsToInsert("tenant-x", EXISTING, undefined, true)
    const after = [...EXISTING, ...rows.map((r, i) => ({ id: `n${i}`, code: String(r.code), name: String(r.name), deduct_rate: r.deduct_rate as number }))]
    expect(presetRowsToInsert("tenant-x", after, undefined, true)).toEqual([])
  })

  it("只寫業主確認的 codes；名稱相同但 code 不同的既有假別不重建、不覆寫", () => {
    const existing = [...EXISTING, { id: "t-x", code: "option_abc", name: "婚 假", paid: true, deduct_rate: null }]
    const rows = presetRowsToInsert("tenant-x", existing, ["marriage", "official"], false)
    expect(rows.map((r) => r.code)).toEqual(["official"])
    expect(rows[0]).not.toHaveProperty("statutory_kind")
  })

  it("給薪比例依法：全薪 0、半薪 0.5、不給薪 1", () => {
    const rate = (code: string) => STATUTORY_LEAVE_PRESETS.find((p) => p.code === code)?.deductRate
    for (const c of ["annual", "marriage", "bereavement_8", "bereavement_6", "bereavement_3", "official", "occupational_injury", "prenatal", "paternity", "maternity"])
      expect(rate(c)).toBe(0)
    for (const c of ["sick", "menstrual", "pregnancy_rest"]) expect(rate(c)).toBe(0.5)
    for (const c of ["personal", "family_care", "parental", "miscarriage_short"]) expect(rate(c)).toBe(1)
    expect(rate("miscarriage_4w")).toBe(0)
  })

  it("扣薪比例檢查：既有五種都合法；扣得比法定多才列", () => {
    expect(auditDeductRates(EXISTING)).toEqual([])
    const bad = auditDeductRates([{ id: "b", code: "sick", name: "病假", paid: false, deduct_rate: null }])
    expect(bad).toEqual([{ id: "b", code: "sick", name: "病假", current: 1, expected: 0.5, law: "勞工請假規則 §4" }])
    // 比法定更優（事假給薪）不列
    expect(auditDeductRates([{ id: "p", code: "personal", name: "事假", paid: true, deduct_rate: "0" }])).toEqual([])
  })
})

describe("產假年資未滿 6 個月減半（勞基法 §50）", () => {
  it("認產假／流產假，不認陪產、產檢", () => {
    expect(isMaternityLeaveType({ code: "maternity", name: "產假" })).toBe(true)
    expect(isMaternityLeaveType({ code: "option_1", name: "流產假" })).toBe(true)
    expect(isMaternityLeaveType({ code: "miscarriage_4w", name: "流產假（妊娠 3 個月以上）" })).toBe(true)
    expect(isMaternityLeaveType({ code: "miscarriage_short", name: "流產假（妊娠未滿 3 個月）" })).toBe(false)
    expect(isMaternityLeaveType({ code: "paternity", name: "陪產檢及陪產假" })).toBe(false)
    expect(isMaternityLeaveType({ code: "prenatal", name: "產檢假" })).toBe(false)
  })

  it("以判斷日（產假起日）比：滿 6 個月 → 照給；未滿 → 減半；月底日對齊", () => {
    expect(underSixMonths("2026-06-15", "2026-12-14")).toBe(true)
    expect(underSixMonths("2026-06-15", "2026-12-31")).toBe(false)
    expect(underSixMonths("2026-08-31", "2027-02-27")).toBe(true)
    expect(underSixMonths("2026-08-31", "2027-02-28")).toBe(false)
    expect(underSixMonths(null, "2026-12-31")).toBe(false)
  })

  it("未滿 6 個月：產假 code 改 0.5，其他不動；滿 6 個月回原表", () => {
    const base = new Map([["maternity", 0], ["sick", 0.5]])
    const half = deductRatesForEmployee(base, new Set(["maternity"]), "2026-10-01", "2026-12-31")
    expect(half.get("maternity")).toBe(0.5)
    expect(half.get("sick")).toBe(0.5)
    expect(base.get("maternity")).toBe(0)
    expect(deductRatesForEmployee(base, new Set(["maternity"]), "2025-01-01", "2026-12-31")).toBe(base)
  })
})

describe("法定額度：喪假依親屬關係、產檢、陪產", () => {
  it("code 與名稱都認得", () => {
    expect(statutoryCapKindOf({ code: "bereavement_8", name: "喪假（父母、養父母、繼父母、配偶）" })).toBe("bereavement_8")
    expect(statutoryCapKindOf({ code: "bereavement_6", name: "喪假（祖父母、子女、配偶之父母／養父母／繼父母）" })).toBe("bereavement_6")
    expect(statutoryCapKindOf({ code: "bereavement_3", name: "喪假（曾祖父母、兄弟姊妹、配偶之祖父母）" })).toBe("bereavement_3")
    expect(statutoryCapKindOf({ code: "option_a", name: "喪假-兄弟姊妹" })).toBe("bereavement_3")
    expect(statutoryCapKindOf({ code: "option_b", name: "喪假(祖父母)" })).toBe("bereavement_6")
    expect(statutoryCapKindOf({ code: "option_c", name: "喪假" })).toBe("bereavement_8")
    expect(statutoryCapKindOf({ code: "prenatal", name: "產檢假" })).toBe("prenatal")
    expect(statutoryCapKindOf({ code: "paternity", name: "陪產檢及陪產假" })).toBe("paternity")
    expect(statutoryCapKindOf({ code: "maternity", name: "產假" })).toBeNull()
    expect(statutoryCapKindOf({ code: "official", name: "公假" })).toBeNull()
  })

  it("天數與說明", () => {
    expect(statutoryCapDays("bereavement_8", "2026-12-01")).toBe(8)
    expect(statutoryCapDays("bereavement_6", "2026-12-01")).toBe(6)
    expect(statutoryCapDays("bereavement_3", "2026-12-01")).toBe(3)
    expect(statutoryCapDays("prenatal", "2026-12-01")).toBe(7)
    expect(statutoryCapDays("paternity", "2026-12-01")).toBe(7)
    expect(statutoryCapLabel("bereavement_6", "2026-12-01")).toBe("法定喪假 6 日（依親屬關係）")
  })
})

describe("MCP 分級：一鍵補齊法定假別", () => {
  it("POST /leave-types/statutory-presets 是最高風險（須老闆在畫面確認）；GET 預覽不是", async () => {
    const { dangerOf } = await import("../services/mcp/danger.js")
    expect(dangerOf("POST", "/leave-types/statutory-presets", { codes: ["marriage"] })).toEqual({
      label: "一鍵補齊法定假別（新增多個假別與給薪規則）",
      tier: "high",
    })
    expect(dangerOf("GET", "/leave-types/statutory-presets")).toBeNull()
  })
})

describe("既有假別比對放寬與疑似重複（2026-12-11 第二次驗收）", () => {
  const T = (code: string, name: string) => ({ id: `t-${code}`, code, name, paid: true, deduct_rate: null })
  it("泛用「喪假」視為三項喪假都已存在，不新增 bereavement_8/6/3，預覽附註保留", () => {
    const plan = planStatutoryPresets([T("funeral", "喪假")])
    const b = plan.filter((i) => /^bereavement_/.test(i.code))
    expect(b.every((i) => i.existing?.code === "funeral" && i.suspectedDuplicate)).toBe(true)
    expect(b[0]!.note).toBe("既有「喪假」將保留，如需分 8/6/3 日請自行改名或停用")
    expect(presetRowsToInsert("tenant", [T("funeral", "喪假")], undefined, false).some((r) => /^bereavement_/.test(String(r.code)))).toBe(false)
  })
  it("寫了親屬關係的喪假只對應到該項；上限判斷用同一套規則", () => {
    const plan = planStatutoryPresets([T("funeral_gp", "喪假（祖父母）")])
    expect(plan.find((i) => i.code === "bereavement_6")?.existing?.code).toBe("funeral_gp")
    expect(plan.find((i) => i.code === "bereavement_8")?.existing).toBeNull()
    expect(plan.find((i) => i.code === "bereavement_3")?.existing).toBeNull()
    expect(statutoryCapKindOf({ code: "funeral_gp", name: "喪假（祖父母）" })).toBe("bereavement_6")
    expect(statutoryCapKindOf({ code: "funeral", name: "喪假" })).toBe("bereavement_8")
  })
  it("特休比對年假／annual／pto；病假(半薪) 視為病假；皆列疑似重複", () => {
    const plan = planStatutoryPresets([T("leave_y", "年假"), T("pto", "Paid time off"), T("sick_half", "病假(半薪)")])
    const annual = plan.find((i) => i.code === "annual")!
    expect(annual.existing?.code).toBe("leave_y")
    expect(annual.suspectedDuplicate).toBe(true)
    expect(planStatutoryPresets([T("pto", "PTO")]).find((i) => i.code === "annual")?.existing?.code).toBe("pto")
    const sick = plan.find((i) => i.code === "sick")!
    expect(sick.existing?.code).toBe("sick_half")
    expect(sick.suspectedDuplicate).toBe(true)
  })
  it("同 code 的既有假別不算疑似重複", () => {
    expect(planStatutoryPresets(EXISTING).some((i) => i.suspectedDuplicate)).toBe(false)
  })
})
