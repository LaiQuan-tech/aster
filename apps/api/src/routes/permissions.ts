import { Router, type Request, type Response, type NextFunction } from "express"
import { z } from "zod"
import {
  BOSS_ONLY_CAPABILITIES,
  CAPABILITIES,
  PERMISSION_LEVEL_LABELS,
  PERMISSION_LEVELS,
  PERMISSION_ROLES,
  PERMISSION_ROLE_LABELS,
  canPermission,
  isCapabilityKey,
  permissionLevel,
  permissionLockReason,
  permissionMatrix,
  permissionOptions,
  withPermissionOverride,
  type PermissionLevel,
} from "@hr/rules"
import { requireAuth } from "../middleware/auth.js"
import { requireTenant } from "../middleware/tenant.js"
import { resolveSelf } from "../middleware/scope.js"
import { bossIdOf } from "../middleware/matrix-guard.js"
import { isBossOrPlatformAdmin } from "../lib/boss.js"
import { supabaseAdmin } from "../lib/supabase.js"
import { readTenantFeatures, forgetTenantFeatures } from "../lib/tenant-features.js"
import { writeAuditLog } from "../services/audit.js"

export const permissionsRouter = Router()

/**
 * 權限總覽（2026-12-27 業主追加）：所有角色 × 功能矩陣一目瞭然，管理員在此調整。
 *   GET /permissions        — 矩陣＋每個角色目前有幾人（筆數可見）＋我能不能改
 *   PUT /permissions/cell   — 改一格 {capability, role, level}，即時生效、寫稽核
 * 防呆：platform_admin 列鎖定（老闆權限不可降）；不能把自己所屬角色的
 * admin.permissions 關掉；租戶沒有 platform_admin 時不能把 hr_admin 的
 * admin.permissions 關掉（最後一位管理員鎖死）；admin.permissions 不能給
 * hr_admin 以外的角色。改的人必須有 admin.permissions edit（老闆視同全開）。
 * 2026-12-28：金流／薪資／獎金／改權限這幾列（BOSS_ONLY_CAPABILITIES）只有老闆或平台管理員能改；
 * 尚未開放調整的格子、或那一格沒有的等級一律 409，不再存下沒作用的設定。
 */

const BOSS_ONLY_MESSAGE = "金流、薪資、獎金與權限本身的設定，只有老闆或平台管理員可以改。"

async function loadContext(tenantId: string, userId: string | undefined) {
  const self = userId ? await resolveSelf(tenantId, userId) : null
  const { data, error } = await readTenantFeatures(tenantId)
  if (error) throw new Error(`permissions features: ${error.message}`)
  const features = (data?.features ?? {}) as Record<string, unknown>
  const isBoss = isBossOrPlatformAdmin(bossIdOf(features), self)
  const canEdit = !!self && (isBoss || canPermission(features, self.role, "admin.permissions", "edit"))
  return { self, features, isBoss, canEdit }
}

permissionsRouter.get("/permissions", requireAuth, requireTenant, async (req: Request, res: Response, next: NextFunction) => {
  const tenantId = res.locals.tenantId as string
  try {
    const { self, features, isBoss, canEdit } = await loadContext(tenantId, req.auth?.userId)
    if (!self || (!canEdit && !canPermission(features, self.role, "admin.permissions", "view"))) {
      res.status(403).json({ error: "forbidden" })
      return
    }
    const { data: emps, error } = await supabaseAdmin
      .from("employees")
      .select("role, status")
      .eq("tenant_id", tenantId)
    if (error) throw new Error(`permissions employees: ${error.message}`)
    const counts: Record<string, number> = {}
    for (const e of emps ?? []) {
      if ((e as { status?: string }).status !== "active") continue
      const role = String((e as { role?: unknown }).role ?? "employee")
      counts[role] = (counts[role] ?? 0) + 1
    }
    res.status(200).json({
      roles: PERMISSION_ROLES.map((role) => ({ role, label: PERMISSION_ROLE_LABELS[role], activeCount: counts[role] ?? 0 })),
      levels: PERMISSION_LEVELS,
      capabilities: CAPABILITIES,
      matrix: permissionMatrix(features).map((row) => ({
        capability: row.capability.key,
        cells: row.cells,
        // 這一列目前登入者能不能改；不能改時附白話原因。
        editable: canEdit && (isBoss || !BOSS_ONLY_CAPABILITIES.has(row.capability.key)),
        readOnlyReason: isBoss || !BOSS_ONLY_CAPABILITIES.has(row.capability.key) ? null : BOSS_ONLY_MESSAGE,
      })),
      canEdit,
      isBoss,
      myRole: self.role,
      note: "改完立即生效並留稽核紀錄；老闆／平台管理員那一欄鎖定，不能降權。",
    })
  } catch (err) {
    next(err)
  }
})

const cellBody = z.object({
  capability: z.string().trim().min(1),
  role: z.string().trim().min(1),
  level: z.enum(PERMISSION_LEVELS),
})

permissionsRouter.put("/permissions/cell", requireAuth, requireTenant, async (req: Request, res: Response, next: NextFunction) => {
  const tenantId = res.locals.tenantId as string
  const parsed = cellBody.safeParse(req.body)
  if (!parsed.success || !isCapabilityKey(parsed.data.capability)) {
    res.status(400).json({ error: "invalid_body" })
    return
  }
  const { capability, role, level } = parsed.data as { capability: string; role: string; level: PermissionLevel }
  try {
    const { self, features, isBoss, canEdit } = await loadContext(tenantId, req.auth?.userId)
    if (!self || !canEdit) {
      res.status(403).json({ error: "forbidden", message: "你沒有調整權限的權限，請找老闆或管理員。" })
      return
    }
    if (!isBoss && BOSS_ONLY_CAPABILITIES.has(capability)) {
      res.status(403).json({ error: "boss_only", message: BOSS_ONLY_MESSAGE })
      return
    }
    if (role === "platform_admin") {
      res.status(409).json({ error: "boss_locked", message: "老闆／平台管理員的權限鎖定，不能降權。" })
      return
    }
    if (!(PERMISSION_ROLES as readonly string[]).includes(role)) {
      res.status(400).json({ error: "invalid_role" })
      return
    }
    if (capability === "admin.permissions") {
      if (role !== "hr_admin") {
        res.status(409).json({ error: "permission_admin_hr_only", message: "「權限總覽與調整」只能給老闆／平台管理員與 HR。" })
        return
      }
      if (level === "none" || level === "view") {
        // 不能把自己鎖死；沒有 platform_admin 在職時，HR 是最後的管理員也不能關。
        if (self.role === "hr_admin") {
          res.status(409).json({ error: "cannot_lock_self", message: "不能把自己所屬角色（HR）的權限調整關掉，會把自己鎖在外面。" })
          return
        }
        const { data: admins, error: adminsError } = await supabaseAdmin
          .from("employees")
          .select("id")
          .eq("tenant_id", tenantId)
          .eq("role", "platform_admin")
          .eq("status", "active")
        if (adminsError) throw new Error(`permissions admins: ${adminsError.message}`)
        if (!admins || admins.length === 0) {
          res.status(409).json({ error: "last_admin", message: "公司目前沒有在職的平台管理員，HR 是最後能調整權限的人，不能關掉。" })
          return
        }
      }
    }
    const options = permissionOptions(capability, role)
    if (!options.includes(level)) {
      res.status(409).json({
        error: options.length === 0 ? "cell_locked" : "level_not_available",
        message:
          options.length === 0
            ? `這一格${permissionLockReason(capability, role) ?? "尚未開放調整"}，沒有變更。`
            : `這一格只能選：${options.map((o) => PERMISSION_LEVEL_LABELS[o]).join("、")}。`,
      })
      return
    }
    const before = permissionLevel(features, role, capability)
    if (before === level) {
      res.status(200).json({ capability, role, level, changed: false })
      return
    }
    const nextFeatures = withPermissionOverride(features, capability, role, level)
    const { error } = await supabaseAdmin.from("tenants").update({ features: nextFeatures }).eq("id", tenantId)
    if (error) throw new Error(`permissions update: ${error.message}`)
    forgetTenantFeatures(tenantId)
    await writeAuditLog({
      tenantId,
      tableName: "tenants",
      recordId: tenantId,
      action: "UPDATE",
      oldRow: { permission: { capability, role, level: before } },
      newRow: { permission: { capability, role, level } },
      actorEmpId: self.id,
      context: `權限總覽調整：${PERMISSION_ROLE_LABELS[role as keyof typeof PERMISSION_ROLE_LABELS] ?? role} 的「${CAPABILITIES.find((c) => c.key === capability)?.label ?? capability}」由 ${before} 改為 ${level}`,
    })
    res.status(200).json({ capability, role, level, changed: true })
  } catch (err) {
    next(err)
  }
})
