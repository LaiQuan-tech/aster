import { describe, expect, it } from "vitest"
import { parseRuleConfig, resolvePayDate } from "@hr/rules"
import { DEFAULT_RULE_CONFIG } from "../lib/default-rule-config.js"
import { buildHourlyAttendanceStatementGrid, excelInsuredLine, hourlyStatementNote } from "../lib/statements/hourly-attendance-statement.js"
import { DEFAULT_ADDRESS, phoneFaxLine } from "../lib/letterhead.js"
import { tenantSettingsSchema } from "../routes/tenant.js"
import type { StatementGrid } from "../lib/statements/grid.js"
import { fakeStatementData } from "./fixtures/statement-fixture.js"

/** C6（2026-12-11 業主 Excel）：抬頭、給付日期、備註統編、投保薪資列、表尾「製表」。假資料。 */

const rules = parseRuleConfig(DEFAULT_RULE_CONFIG)
const cellsOf = (g: StatementGrid) => g.cells.map((c) => ({ ...c, t: c.text ?? String(c.value ?? "") }))

describe("抬頭", () => {
  it("預設地址＝新北市三重區新北大道二段260號5樓之2；電話傳真「T:{phone} F:{fax}」", () => {
    expect(DEFAULT_ADDRESS).toBe("新北市三重區新北大道二段260號5樓之2")
    expect(phoneFaxLine("02-1111-2222", "02-1111-3333")).toBe("T:02-1111-2222 F:02-1111-3333")
    expect(phoneFaxLine("02-1111-2222", "")).toBe("T:02-1111-2222")
    expect(phoneFaxLine(undefined, undefined)).toBe("")
  })
  it("站台設定 API 收地址／電話／傳真／統編（統編只收數字）", () => {
    expect(tenantSettingsSchema.safeParse({ branding: { address: "x", phone: "1", fax: "2", taxId: "12345678" } }).success).toBe(true)
    expect(tenantSettingsSchema.safeParse({ branding: { taxId: "12A" } }).success).toBe(false)
    expect(tenantSettingsSchema.safeParse({ branding: { taxId: "" } }).success).toBe(true)
  })
})

describe("給付日期（規則 payroll.payDay）", () => {
  it("沒設定＝null（不顯示，現行行為）", () => {
    expect(resolvePayDate(rules, "2026-11", "hourly")).toBeNull()
  })
  it("時薪制次月 5 日、月薪制次月 10 日；跨年、月底夾住", () => {
    const r = parseRuleConfig({ ...DEFAULT_RULE_CONFIG, payroll: { ...DEFAULT_RULE_CONFIG.payroll, payDay: { hourly: 5, monthly: 10 } } })
    expect(resolvePayDate(r, "2026-11", "hourly")).toBe("2026-12-05")
    expect(resolvePayDate(r, "2026-11", "monthly")).toBe("2026-12-10")
    expect(resolvePayDate(r, "2026-11", "by_attendance_days")).toBe("2026-12-10")
    expect(resolvePayDate(r, "2026-12", "hourly")).toBe("2027-01-05")
    const r31 = parseRuleConfig({ ...DEFAULT_RULE_CONFIG, payroll: { ...DEFAULT_RULE_CONFIG.payroll, payDay: { monthly: 31 } } })
    expect(resolvePayDate(r31, "2027-01", "monthly")).toBe("2027-02-28")
  })
  it("格線用民國格式「115.12.5」", () => {
    const d = { ...fakeStatementData(), period: "2026-11", rules, payDate: "2026-12-05" }
    const g = cellsOf(buildHourlyAttendanceStatementGrid(d))
    const label = g.find((c) => c.t === "給付日期:")!
    expect(g.find((c) => c.row === label.row && c.col === 1)?.t).toBe("115.12.5")
  })
})

describe("備註、投保薪資列、製表", () => {
  it("備註：加班認定文字後接「發票請打公司統編NO.」；沒設統編不印", () => {
    const base = { rules, mealNote: "", attendance: null }
    expect(hourlyStatementNote({ ...base, company: { name: "a", address: "", phone: "", taxId: "12345678" } })).toMatch(/加班.*；發票請打公司統編NO\.12345678$/)
    expect(hourlyStatementNote({ ...base, company: { name: "a", address: "", phone: "" } })).not.toContain("統編")
  })
  it("投保薪資列：「115.3.26 投保薪資調整33000 115.4.21 投保薪資調整38200」，兼職加註", () => {
    const salary = {
      laborInsuredSalary: 38200,
      nhiDependents: 0,
      insuredAdjustments: [
        { effectiveOn: "2026-04-21", laborInsuredSalary: 38200 },
        { effectiveOn: "2026-03-26", laborInsuredSalary: 33000 },
      ],
    }
    expect(excelInsuredLine(salary, "regular")).toBe("115.3.26 投保薪資調整33000 115.4.21 投保薪資調整38200")
    expect(excelInsuredLine(salary, "parttime")).toBe("115.3.26 投保薪資調整33000 115.4.21 投保薪資調整38200 勞健保加保部分工時")
    expect(excelInsuredLine({ laborInsuredSalary: 30300, nhiDependents: 0 }, null)).toBe("投保薪資 30,300")
    expect(excelInsuredLine(null, "兼職")).toBe("勞健保加保部分工時")
    expect(excelInsuredLine(null, null)).toBeNull()
  })
  it("表尾最後一行 I:J「製表：姓名」", () => {
    const d = { ...fakeStatementData(), period: "2026-11", rules }
    const grid = buildHourlyAttendanceStatementGrid(d)
    const last = Math.max(...grid.cells.map((c) => c.row))
    const maker = grid.cells.find((c) => c.row === last && c.col === 8)
    expect(maker?.value).toBe("製表：測試員工甲")
    expect(maker?.colSpan).toBe(2)
    expect(grid.page?.printArea).toBe(`A1:J${last + 1}`)
  })
})
