import type { Request, Response } from "express"
import {
  CAPABILITIES,
  PERMISSION_LEVEL_LABELS,
  canPermission,
  permissionOptions,
  type PermissionLevel,
} from "@hr/rules"
import { loadCallerRow } from "./scope.js"
import { matrixRouteFor, type MatrixRoute } from "./matrix-routes.js"
import { readTenantFeatures } from "../lib/tenant-features.js"
import { restrictActorToEmployee } from "../lib/request-context.js"
import { effectiveRole, isActiveStatus } from "../lib/actor-status.js"
import { isBossOrPlatformAdmin } from "../lib/boss.js"

export function bossIdOf(features: unknown): string | null {
  const approval = (features as { approval?: { fallbackApproverEmpId?: unknown } } | null | undefined)?.approval
  const id = approval?.fallbackApproverEmpId
  return typeof id === "string" && id.length > 0 ? id : null
}

/** 被權限總覽擋下時給人看的說明。 */
export function matrixDeniedMessage(capability: string, min: PermissionLevel): string {
  const label = CAPABILITIES.find((c) => c.key === capability)?.label ?? capability
  return `你的角色沒有「${label}」的「${PERMISSION_LEVEL_LABELS[min]}」權限；需要的話請老闆或管理員到「管理 → 權限總覽」調整。`
}

/** 這支路由歸矩陣哪一格；不歸任何一格＝null。 */
export function matrixRuleOf(req: Request): MatrixRoute | null {
  return matrixRouteFor(req.method, (req.route as { path?: unknown } | undefined)?.path, req.params ?? {})
}

/**
 * 權限矩陣疊加（2026-12-28）：requireTenant 解出租戶後呼叫。這支路由歸矩陣某一格、而呼叫者角色在那格的等級不夠
 * → 本請求把他當一般員工（有效角色降成 employee，與停用帳號同一套機制，lib/actor-status.ts），
 * 所以**只會收緊**：角色守門 403、共用端點只剩自己的資料。老闆／平台管理員、尚未開放調整的格子一律不動。
 * 查設定失敗往上丟（回錯誤，不當作沒設定而放行）。
 */
export async function applyPermissionMatrix(req: Request, res: Response, tenantId: string, rule: MatrixRoute): Promise<void> {
  const userId = req.auth?.userId
  if (!userId) return
  const { data: caller, error } = await loadCallerRow(tenantId, userId)
  // 查不到呼叫者：後面的角色守門／resolveSelf 照原本的規則處理。
  if (error || !caller) return
  const role = effectiveRole(caller.role, caller.status)
  if (permissionOptions(rule.capability, role).length === 0) return
  const { data: tenant, error: featuresError } = await readTenantFeatures(tenantId)
  if (featuresError) throw new Error(`permission matrix: ${featuresError.message}`)
  if (isBossOrPlatformAdmin(bossIdOf(tenant?.features), { id: caller.id, role, active: isActiveStatus(caller.status) })) return
  if (canPermission(tenant?.features, role, rule.capability, rule.min)) return
  res.locals.matrixDenied = matrixDeniedMessage(rule.capability, rule.min)
  restrictActorToEmployee(caller.id)
}
