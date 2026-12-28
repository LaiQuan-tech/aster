import { describe, expect, it, vi } from "vitest"
import { CAPABILITIES, PERMISSION_ROLES, canPermission, permissionOptions } from "@hr/rules"

vi.mock("../lib/supabase.js", async () => (await import("./helpers/fake-supabase.js")).fakeSupabaseModule())

import * as appModule from "../app.js"
import { requireFinance, requireHrAdmin } from "../middleware/role.js"
import { MATRIX_ROUTES } from "../middleware/matrix-routes.js"

/** 權限總覽對照表：每一條都要真的存在、HR／會計端點都有歸屬、預設值不擋任何原本能做事的角色（2026-12-28）。 */
type Layer = { route?: { path: string | string[]; stack: Array<{ method: string; handle: unknown }> }; handle?: { stack?: Layer[] } }

const registered = new Map<string, unknown[]>()
function walk(stack: Layer[]): void {
  for (const layer of stack) {
    if (layer.route) {
      for (const path of [layer.route.path].flat()) {
        for (const h of layer.route.stack) {
          const key = `${h.method.toUpperCase()} ${path}`
          registered.set(key, [...(registered.get(key) ?? []), h.handle])
        }
      }
    } else if (layer.handle?.stack) walk(layer.handle.stack)
  }
}
const exported = appModule as unknown as Record<string, unknown>
const app = (typeof exported.createApp === "function" ? (exported.createApp as () => unknown)() : exported.app) as { router: { stack: Layer[] } }
walk(app.router.stack)

/** 只有 HR／會計能用、但刻意不歸任何一格（理由見右）。 */
const UNMAPPED = new Set<string>([
  "GET /imports/:kind/template", // 匯入依種類歸屬（matrixRouteFor）
  "POST /imports/:kind",
  "GET /dashboard/boss-summary", // 首頁彙總跨多格，在 buildBossSummary 逐塊裁切
])

describe("MATRIX_ROUTES", () => {
  it("對照表的每一條都是真的註冊過的路由", () => {
    expect(registered.size).toBeGreaterThan(300)
    expect([...MATRIX_ROUTES.keys()].filter((k) => !registered.has(k))).toEqual([])
    const keys = new Set(CAPABILITIES.map((c) => c.key))
    expect([...MATRIX_ROUTES.values()].filter((r) => !keys.has(r.capability))).toEqual([])
  })

  it("HR／會計守門的端點都歸到某一格（漏掉＝那一格改了沒作用）", () => {
    const missing = [...registered]
      .filter(([key, handlers]) => (handlers.includes(requireHrAdmin) || handlers.includes(requireFinance)) && !MATRIX_ROUTES.has(key) && !UNMAPPED.has(key))
      .map(([key]) => key)
    expect(missing).toEqual([])
  })

  it("沒有任何覆寫時：角色守門放行的角色，矩陣一定也放行", () => {
    const blocked: string[] = []
    for (const [key, rule] of MATRIX_ROUTES) {
      const handlers = registered.get(key) ?? []
      const passes = (role: string) =>
        handlers.includes(requireHrAdmin) ? role === "hr_admin" : handlers.includes(requireFinance) ? role === "hr_admin" || role === "accountant" : true
      for (const role of PERMISSION_ROLES) {
        if (role === "platform_admin" || !passes(role)) continue
        // 主管、總務、一般員工這三種角色在 API 裡沒有任何「靠角色」的權限（部門主管、專案負責人看的是指派，不看角色），
        // 被當成一般員工不會改變任何事；只有 HR 與會計的角色真的有作用。
        if ((role !== "hr_admin" && role !== "accountant") || permissionOptions(rule.capability, role).length === 0) continue
        // 個人資料的寫入：handler 只認 HR 或本人，會計本來就只能改自己的。
        if (role === "accountant" && key.includes("/employees/:empId/")) continue
        if (!canPermission(null, role, rule.capability, rule.min)) blocked.push(`${role} ${key}`)
      }
    }
    expect(blocked).toEqual([])
  })
})
