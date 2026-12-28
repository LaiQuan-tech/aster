import type { Request, Response, NextFunction } from "express"
import { loadCallerRow } from "./scope.js"
import { applyPermissionMatrix, matrixRuleOf } from "./matrix-guard.js"
import { setActor } from "../lib/request-context.js"

/**
 * Enforces tenant scoping: pulls `tenant_id` from the authenticated user's
 * app_metadata and stashes it in `res.locals.tenantId` for downstream queries.
 * Responds 403 `no_tenant` when no tenant is associated with the user.
 *
 * Must run after requireAuth (which populates req.auth).
 *
 * 稽核操作者（2026-12-27 稽核盤點）：寫入請求（POST/PUT/PATCH/DELETE）在這裡
 * 統一解出呼叫者的 employee 並 setActor，DB trigger audit_row() 與應用層
 * writeAuditLog 才記得到「誰改的」。以前只有走 requireRole／resolveSelf 的
 * route 會 setActor，自助型寫入（員工自改個資 employee-profile、上傳申請單
 * 附件 attachments、個人偏好／筆記、MCP 金鑰自助管理等）寫出的稽核列
 * actor_emp_id 是 NULL——改了什麼有記、誰改的沒記。loadCallerRow 有請求內
 * memo，後續 requireRole／resolveSelf 共用同一份，不多查；讀取請求不解
 * （actor 只對寫入有意義，省一次查詢）。解不到（platform_admin 非本租戶
 * 員工、查詢失敗）一律放行不擋業務——稽核缺 actor 不能讓操作失敗。
 */
export async function requireTenant(req: Request, res: Response, next: NextFunction) {
  const tenantId = req.auth?.appMetadata?.tenant_id
  if (!tenantId) {
    res.status(403).json({ error: "no_tenant" })
    return
  }
  res.locals.tenantId = tenantId
  if (req.method !== "GET" && req.method !== "HEAD" && req.method !== "OPTIONS" && req.auth?.userId) {
    try {
      const { data } = await loadCallerRow(String(tenantId), req.auth.userId)
      if (data) setActor(data.id)
    } catch {
      // 稽核 actor 解不到就記 NULL，不擋業務寫入。
    }
  }
  // 權限總覽（矩陣）疊在既有角色守門之上，只收緊（middleware/matrix-guard.ts）；查設定失敗 → 回錯誤，不放行。
  const rule = matrixRuleOf(req)
  if (!rule) {
    next()
    return
  }
  try {
    await applyPermissionMatrix(req, res, String(tenantId), rule)
  } catch (err) {
    next(err)
    return
  }
  next()
}
