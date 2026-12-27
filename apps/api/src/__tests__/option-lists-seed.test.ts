import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { OPTION_LISTS } from "../services/option-lists.js"

/** I-15 種子：migration 0224 與程式裡的預設名單一致、可重跑、不碰既有資料。 */
const read = (dir: string) => readFileSync(new URL(`../../../../packages/db/${dir}/0224_company_and_discipline_seeds.sql`, import.meta.url), "utf8")
const SQL = read("sql")

describe("22 科目與五家公司種子", () => {
  const defaults = OPTION_LISTS.find((l) => l.key === "subcontract_discipline")!.defaults

  it("剛好 22 科、代碼與名稱不重複，含規格寫到的 7 科", () => {
    expect(defaults).toHaveLength(22)
    expect(new Set(defaults.map((d) => d.code)).size).toBe(22)
    expect(new Set(defaults.map((d) => d.label)).size).toBe(22)
    expect(defaults.slice(0, 7).map((d) => d.label)).toEqual(["電機", "空調", "消防", "汙水", "弱電", "水電", "綠建築"])
  })

  it("migration 的名單與程式逐列相同；sql 與 migrations 兩份一字不差", () => {
    const rows = [...SQL.matchAll(/^ {2}\('([a-z_]+)', '([^']+)', (\d+)\)/gm)].map((m) => ({ code: m[1], label: m[2], sortOrder: Number(m[3]) }))
    expect(rows).toEqual(defaults)
    expect(read("migrations")).toBe(SQL)
  })

  it("只 INSERT、不改不刪；五家公司都在、統編不寫入", () => {
    expect(SQL.replace(/--.*$/gm, "")).not.toMatch(/\b(UPDATE|DELETE|DROP|TRUNCATE)\b/i)
    for (const name of ["亞斯特", "維安", "紅爐", "龍權", "偉成"]) expect(SQL).toContain(`('${name}')`)
    expect(SQL.replace(/--.*$/gm, "")).not.toMatch(/tax_id|bank_account/)
    expect(SQL.match(/ON CONFLICT DO NOTHING/g)).toHaveLength(2)
  })
})
