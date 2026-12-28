import type { Request, Response, NextFunction } from "express"
import { loadCallerRow } from "./scope.js"
import { setActor } from "../lib/request-context.js"
import { actorRoleOf } from "../lib/actor-status.js"

/**
 * Builds a middleware that authorises the current user against an allow-list of
 * roles. The user's role is looked up from the `employees` table scoped to the
 * tenant resolved by requireTenant (`res.locals.tenantId`) and the authed user
 * (`req.auth.userId`). Responds 403 when the user has no matching employee row
 * or their role is not in `roles`.
 *
 * Must run after requireAuth + requireTenant.
 */
export function requireRole(roles: string[]) {
  return async function roleGuard(req: Request, res: Response, next: NextFunction) {
    const tenantId = res.locals.tenantId as string | undefined
    const userId = req.auth?.userId
    if (!tenantId || !userId) {
      res.status(403).json({ error: "forbidden" })
      return
    }

    // 同一請求只查一次：handler 之後的 resolveSelf 等共用這一份（middleware/scope.ts loadCallerRow）。
    const { data, error } = await loadCallerRow(tenantId, userId)

    if (error || !data) {
      res.status(403).json({ error: "forbidden" })
      return
    }

    // 稽核：記下呼叫者，之後本請求所有 DB 寫入都由 trigger 記 actor（lib/request-context.ts）。
    setActor(data.id)

    // 有效角色：非在職（status ≠ 'active'）一律當 employee（lib/actor-status.ts）——停用／離職帳號不得行使管理權限。
    const role = actorRoleOf(data.id, data.role, data.status)
    // matrixDenied：權限總覽把這個角色在本端點的等級調低了（middleware/matrix-guard.ts）。
    const matrixDenied = res.locals.matrixDenied as string | undefined
    if (matrixDenied || !roles.includes(role)) {
      res.status(403).json({ error: "forbidden", ...(matrixDenied ? { message: matrixDenied } : {}) })
      return
    }

    next()
  }
}

export const requireHrAdmin = requireRole(["hr_admin", "platform_admin"])
/**
 * 財務層（W4，2026-09-22 業主決策 3）：HR／平台管理員＋會計（employees.role='accountant'）。
 * 會計可用專案與財務（發票／請款／入帳／放款／複委託付款）、報銷、預支、出勤月表
 * 與人員基本資料；薪資作業／薪資單／獎金批次／租戶設定／規則參數／備份／員工寫入
 * 維持 requireHrAdmin。清單與 middleware/scope.ts 的 FINANCE_ROLES 同步。
 */
export const requireFinance = requireRole(["hr_admin", "platform_admin", "accountant"])
