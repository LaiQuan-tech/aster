import type { Request, Response, NextFunction } from "express"
import { canPermission, type PermissionLevel } from "@hr/rules"
import { loadCallerRow } from "./scope.js"
import { readTenantFeatures } from "../lib/tenant-features.js"
import { setActor } from "../lib/request-context.js"
import { actorRoleOf } from "../lib/actor-status.js"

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
  const [{ data: caller, error }, { data: tenant }] = await Promise.all([
    loadCallerRow(tenantId, userId),
    readTenantFeatures(tenantId),
  ])
  if (error || !caller) return false
  setActor(caller.id)
  const role = actorRoleOf(caller.id, caller.role, caller.status)
  const features = tenant?.features as Record<string, unknown> | null | undefined
  const bossId = (features?.approval as { fallbackApproverEmpId?: unknown } | undefined)?.fallbackApproverEmpId
  if (typeof bossId === "string" && bossId.toLowerCase() === caller.id.toLowerCase()) return true
  return canPermission(features, role, capability, min)
}

export function requireCapability(capability: string, min: PermissionLevel = "view") {
  return async function capabilityGuard(req: Request, res: Response, next: NextFunction) {
    const tenantId = res.locals.tenantId as string | undefined
    if (!tenantId || !(await callerCapability(tenantId, req.auth?.userId, capability, min))) {
      res.status(403).json({ error: "forbidden", capability })
      return
    }
    next()
  }
}
