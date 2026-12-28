import type { Request, Response, NextFunction } from "express"
import { canPermission, type PermissionLevel } from "@hr/rules"
import { isHrRole, loadCallerRow } from "./scope.js"
import { readTenantFeatures } from "../lib/tenant-features.js"
import { setActor } from "../lib/request-context.js"
import { actorRoleOf, isActiveStatus } from "../lib/actor-status.js"
import { isBossOrPlatformAdmin } from "../lib/boss.js"
import { bossIdOf, matrixDeniedMessage } from "./matrix-guard.js"

/**
 * 能力守門（2026-12-27）：權限矩陣（@hr/rules permissions，單一來源）的 API 層執行。
 * 讀 tenants.features.permissionMatrix 覆寫＋預設，管理員在權限總覽頁改完下一個請求就生效。
 * 老闆（features.approval.fallbackApproverEmpId 本人）視同 platform_admin 全開，
 * 與 lib/boss.ts 的既有規則一致——矩陣改不掉老闆權限。
 */
export async function callerCapability(
  tenantId: string,
  userId: string | null | undefined,
  capability: string,
  min: PermissionLevel,
): Promise<boolean> {
  if (!userId) return false
  const [{ data: caller, error }, { data: tenant, error: tenantError }] = await Promise.all([
    loadCallerRow(tenantId, userId),
    readTenantFeatures(tenantId),
  ])
  // 讀不到設定就不放行：否則被收緊的角色會在資料庫短暫異常時拿回預設權限。
  if (error || tenantError || !caller) return false
  setActor(caller.id)
  const role = actorRoleOf(caller.id, caller.role, caller.status)
  const features = tenant?.features
  // 老闆本人（且仍在職）與在職平台管理員＝全開；停用／離職的老闆不算（lib/boss.ts）。
  if (isBossOrPlatformAdmin(bossIdOf(features), { id: caller.id, role, active: isActiveStatus(caller.status) })) return true
  return canPermission(features, role, capability, min)
}

export function requireCapability(capability: string, min: PermissionLevel = "view") {
  return async function capabilityGuard(req: Request, res: Response, next: NextFunction) {
    const tenantId = res.locals.tenantId as string | undefined
    if (!tenantId || !(await callerCapability(tenantId, req.auth?.userId, capability, min))) {
      res.status(403).json({ error: "forbidden", capability, message: matrixDeniedMessage(capability, min) })
      return
    }
    next()
  }
}

/**
 * 出勤頁／出勤統計表上附帶的薪資金額看不看得到：HR 角色，且權限總覽「薪資與月結發薪」沒有被調成看不到。
 * `role` 傳 resolveSelf 的有效角色（會計等非 HR 一律看不到，不查設定）。
 */
export async function canSeePayrollMoney(tenantId: string, userId: string, role: string | null | undefined): Promise<boolean> {
  return isHrRole(role) && (await callerCapability(tenantId, userId, "hr.payroll", "view"))
}
