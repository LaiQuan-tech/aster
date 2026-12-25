import { supabaseAdmin } from "./supabase.js"
import { actorIsInactive } from "./actor-status.js"
import { readTenantFeatures } from "./tenant-features.js"

/**
 * 「老闆」身分的共用判準（2026-10-27 業主：以後平台管理員就是老闆）。
 *
 * 老闆＝租戶 tenants.features.approval.fallbackApproverEmpId（id 不分大小寫比對）。凡是「呼叫者是不是老闆」的檢查，
 * role = platform_admin 一律視同老闆——包括沒設定老闆的租戶。**只放寬 platform_admin**，hr_admin 與其他角色照舊。
 *
 * 套用點（改這裡要一併看）：services/bonus-run-store.ts（獎金核准／退回）、services/late-reports.ts（遲到說明決定）、
 * services/period-lock.ts（重新開放月份、改解鎖名單）、services/privileged-accounts.ts（換老闆、受保護帳號）、
 * services/boss-summary.ts（首頁老闆視角）、services/financial-visibility.ts（集團財務）、services/project-scope.ts（改分潤）。
 *
 * 寄給老闆的通知也同時寄給租戶所有在職 platform_admin（bossNotificationRecipients）。
 * 簽核鏈的「老闆關」（approval_steps／disbursement_approval_steps 的 step_kind='fallback'）：關卡仍只寫老闆一人，
 * 「誰能簽／待我簽核／通知誰」在 services/approval-steps.ts（stepActorStanding、stepNotifyRecipients）動態擴充成
 * 老闆＋任一在職 platform_admin（2026-10-27 業主追加），已在簽核中的單也適用；申請人本人不能簽自己單的老闆關。
 */

export const PLATFORM_ADMIN_ROLE = "platform_admin"

/**
 * 角色是不是 platform_admin。**精確比對**（同 requireRole／isHrRole：DB 存的是 canonicalRole 標準寫法，大小寫變體不帶權限）；
 * 需要正規化的呼叫端（privileged-accounts）自己先 normalizeRole。純函式。
 */
export function isPlatformAdminRole(role: string | null | undefined): boolean {
  return role === PLATFORM_ADMIN_ROLE
}

/** 員工 id 是不是設定的老闆（不分大小寫）。純函式。 */
export function isConfiguredBoss(bossEmpId: string | null | undefined, empId: string | null | undefined): boolean {
  return !!bossEmpId && !!empId && bossEmpId.toLowerCase() === empId.toLowerCase()
}

/**
 * 呼叫者算不算老闆：設定的老闆本人，或 platform_admin（不需要老闆已設定）。沒有員工 id → false。
 * 非在職的呼叫者一律 false（見 lib/actor-status.ts；讀請求情境的標記，其餘為純判斷）。
 */
export function isBossOrPlatformAdmin(
  bossEmpId: string | null | undefined,
  caller: { id?: string | null; role?: string | null; active?: boolean | null } | null | undefined,
): boolean {
  if (!caller?.id) return false
  // 非在職（停用／離職）的老闆或平台管理員不得行使老闆身分（2026-10-27 業主追加；lib/actor-status.ts）：
  // 呼叫端明確帶 active=false，或本請求解出呼叫者時已標記為非在職。
  if (actorIsInactive(caller)) return false
  return isPlatformAdminRole(caller.role) || isConfiguredBoss(bossEmpId, caller.id)
}

/** 租戶所有在職 platform_admin 的員工 id（小寫）。 */
export async function loadPlatformAdminEmpIds(tenantId: string): Promise<string[]> {
  const { data, error } = await supabaseAdmin
    .from("employees")
    .select("id")
    .eq("tenant_id", tenantId)
    .eq("role", PLATFORM_ADMIN_ROLE)
    .eq("status", "active")
  if (error) throw new Error(`boss (platform admins): ${error.message}`)
  return ((data ?? []) as Array<{ id: string }>).map((r) => r.id.toLowerCase())
}

/**
 * 「寄給老闆」的收件人：老闆（可為 null）＋所有在職 platform_admin，去重（不分大小寫）；`exclude` 裡的人不寄
 * （呼叫端原本就有的排除，例如不通知本人／已另外通知的送審人）。查 platform_admin 失敗 → 只寄老闆（通知是盡力而為）。
 */
export async function bossNotificationRecipients(
  tenantId: string,
  bossEmpId: string | null | undefined,
  exclude: ReadonlyArray<string | null | undefined> = [],
): Promise<string[]> {
  const [admins, activeBoss] = await Promise.all([
    loadPlatformAdminEmpIds(tenantId).catch(() => [] as string[]),
    bossEmpId ? activeEmpIdsAmong(tenantId, [bossEmpId]).catch(() => [bossEmpId.toLowerCase()]) : [],
  ])
  // 非在職（停用／離職）的老闆不收「寄給老闆」的通知、也不算可核准的人（2026-10-27 安全驗收 L3／C）。
  // 查不到在職狀態（查詢失敗）→ 照舊算進去（通知是盡力而為）。
  const boss = activeBoss.length > 0 ? bossEmpId : null
  const skip = new Set(exclude.filter((id): id is string => !!id).map((id) => id.toLowerCase()))
  const out: string[] = []
  const seen = new Set<string>()
  for (const id of [boss, ...admins]) {
    if (!id) continue
    const key = id.toLowerCase()
    if (seen.has(key) || skip.has(key)) continue
    seen.add(key)
    out.push(key)
  }
  return out
}

/** 這些員工中哪些是本租戶在職員工（小寫 id）。 */
export async function activeEmpIdsAmong(tenantId: string, empIds: ReadonlyArray<string | null | undefined>): Promise<string[]> {
  const ids = Array.from(new Set(empIds.filter((id): id is string => !!id).map((id) => id.toLowerCase())))
  if (ids.length === 0) return []
  const { data, error } = await supabaseAdmin.from("employees").select("id").eq("tenant_id", tenantId).eq("status", "active").in("id", ids)
  if (error) throw new Error(`boss (active check): ${error.message}`)
  return ((data ?? []) as Array<{ id: string }>).map((r) => r.id.toLowerCase())
}

/** 租戶設定的老闆（features.approval.fallbackApproverEmpId，小寫）；沒設定回 null。不檢查在職。 */
export async function loadConfiguredBossEmpId(tenantId: string): Promise<string | null> {
  const { data, error } = await readTenantFeatures(tenantId)
  if (error) throw new Error(`boss (tenant): ${error.message}`)
  const approval = ((data?.features as Record<string, unknown> | null | undefined)?.approval ?? null) as
    | { fallbackApproverEmpId?: unknown }
    | null
  const id = approval?.fallbackApproverEmpId
  return typeof id === "string" && id.length > 0 ? id.toLowerCase() : null
}

/**
 * 某張單的老闆關有沒有「能簽的老闆」（2026-10-27 安全驗收 L3）：在職的設定老闆、任一在職 platform_admin、
 * 或該關目前的候選（`stepCandidateEmpIds`，例如老闆／平台管理員改派過的人）中，扣掉 `exclude`
 * （申請人、放款單建單人／送簽人／草稿編輯人、本輪已簽過前面關卡的人）後還有沒有人。
 * 沒有 → 呼叫端允許在職、非申請人的 hr_admin 代簽這一關（記稽核「無可用老闆／平台管理員，HR 代簽」）。
 */
export async function bossStepHasEligibleSigner(
  tenantId: string,
  opts: BossSignerQuery,
): Promise<boolean> {
  return (await bossSignerChecker(tenantId))(opts)
}

export type BossSignerQuery = {
  exclude: ReadonlyArray<string | null | undefined>
  stepCandidateEmpIds?: ReadonlyArray<string | null | undefined>
}

/** 同 bossStepHasEligibleSigner，但平台管理員名單與老闆只查一次（列表一次判斷多張單用）。 */
export async function bossSignerChecker(tenantId: string): Promise<(opts: BossSignerQuery) => Promise<boolean>> {
  const [admins, boss] = await Promise.all([loadPlatformAdminEmpIds(tenantId), loadConfiguredBossEmpId(tenantId)])
  const activeMemo = new Map<string, boolean>()
  return async (opts) => {
    const skip = new Set(opts.exclude.filter((id): id is string => !!id).map((id) => id.toLowerCase()))
    if (admins.some((id) => !skip.has(id))) return true
    const others = [...new Set([boss, ...(opts.stepCandidateEmpIds ?? [])].filter((id): id is string => !!id).map((id) => id.toLowerCase()))].filter(
      (id) => !skip.has(id),
    )
    const unknown = others.filter((id) => !activeMemo.has(id))
    if (unknown.length > 0) {
      const active = new Set(await activeEmpIdsAmong(tenantId, unknown))
      for (const id of unknown) activeMemo.set(id, active.has(id))
    }
    return others.some((id) => activeMemo.get(id) === true)
  }
}

/**
 * actor 是否曾對這張單做過「變更簽核人」（讀 audit_logs：leave_requests 的 new_row.decision='change_approver'；
 * 放款單的 new_row.changeApprover=true）。第二輪安全驗收 M2：做過改派的 HR 不能再用 L3 退路代簽同一張單的老闆關。
 * 查詢失敗 → 視為做過（fail closed：寧可不給 L3 代簽）。
 */
export async function actorReassignedRequest(
  tenantId: string,
  tableName: "leave_requests" | "disbursements",
  recordId: string,
  actorEmpId: string,
): Promise<boolean> {
  const { data, error } = await supabaseAdmin
    .from("audit_logs")
    .select("actor_emp_id, new_row")
    .eq("tenant_id", tenantId)
    .eq("table_name", tableName)
    .eq("record_id", recordId)
  if (error) return true
  const me = actorEmpId.toLowerCase()
  return ((data ?? []) as Array<{ actor_emp_id?: string | null; new_row?: unknown }>).some((r) => {
    if ((r.actor_emp_id ?? "").toLowerCase() !== me) return false
    const row = (r.new_row ?? {}) as Record<string, unknown>
    return row.decision === "change_approver" || row.changeApprover === true
  })
}

/**
 * 老闆關「誰能簽」的兩種狀態（第三輪安全驗收 S1）：
 *   fresh＝扣掉申請人與本輪已簽過前面關卡的人後，仍有可簽的老闆／平台管理員／該關候選；
 *   any  ＝只扣掉申請人（不管有沒有簽過前面關卡）仍有可簽的人。
 * 用法：L3（HR 代簽老闆關）只在 `!any`（真的沒有任何老闆／平台管理員）時開放；`!fresh && any`（唯一的老闆／平台管理員
 * 已簽過前面關卡）→ 不開放 HR 代簽，改讓該老闆／平台管理員簽老闆關（同人兩關限制對老闆關的老闆／平台管理員例外，僅限此情況）。
 */
export async function bossSignerState(
  tenantId: string,
  opts: { requesters: ReadonlyArray<string | null | undefined>; earlier: ReadonlyArray<string | null | undefined>; stepCandidateEmpIds?: ReadonlyArray<string | null | undefined> },
  checker?: (q: BossSignerQuery) => Promise<boolean>,
): Promise<{ fresh: boolean; any: boolean }> {
  const check = checker ?? (await bossSignerChecker(tenantId))
  const any = await check({ exclude: opts.requesters, stepCandidateEmpIds: opts.stepCandidateEmpIds })
  if (!any) return { fresh: false, any: false }
  const fresh = await check({ exclude: [...opts.requesters, ...opts.earlier], stepCandidateEmpIds: opts.stepCandidateEmpIds })
  return { fresh, any }
}

/** 全部在職 hr_admin（小寫 id）：老闆關沒有可用老闆／平台管理員時，通知能以 L3 代簽的人（第三輪驗收 4）。 */
export async function loadActiveHrAdminEmpIds(tenantId: string): Promise<string[]> {
  const { data, error } = await supabaseAdmin.from("employees").select("id").eq("tenant_id", tenantId).eq("role", "hr_admin").eq("status", "active")
  if (error) throw new Error(`boss (hr admins): ${error.message}`)
  return ((data ?? []) as Array<{ id: string }>).map((r) => r.id.toLowerCase())
}

/**
 * 老闆關的通知收件人（第三輪驗收 2／4）：候選＋目前設定且在職的老闆＋所有在職 platform_admin（不寄 `exclude`）；
 * 若扣掉申請人後沒有任何可簽的老闆／平台管理員（L3 情況）→ 另寄所有在職、非申請人、本輪沒簽過前面關卡的 hr_admin。
 * 盡力而為：查詢失敗只回候選。
 */
export async function bossStepNotifyRecipients(
  tenantId: string,
  params: {
    candidateEmpIds: ReadonlyArray<string>
    requesters: ReadonlyArray<string | null | undefined>
    earlier?: ReadonlyArray<string | null | undefined>
    /** false＝不寄 L3 代簽的 HR（例：「其他」收款放款單，老闆關不准 HR 代簽，2026-11-17）。預設 true。 */
    allowHrFallback?: boolean
  },
): Promise<string[]> {
  const skip = new Set(params.requesters.filter((id): id is string => !!id).map((id) => id.toLowerCase()))
  const out: string[] = []
  const seen = new Set<string>()
  const push = (id: string | null | undefined) => {
    if (!id) return
    const key = id.toLowerCase()
    if (seen.has(key) || skip.has(key)) return
    seen.add(key)
    out.push(id)
  }
  params.candidateEmpIds.forEach(push)
  try {
    const boss = await loadConfiguredBossEmpId(tenantId)
    for (const id of await bossNotificationRecipients(tenantId, boss, params.requesters)) push(id)
    const any = await bossStepHasEligibleSigner(tenantId, { exclude: params.requesters, stepCandidateEmpIds: params.candidateEmpIds })
    if (!any && params.allowHrFallback !== false) {
      const earlier = new Set((params.earlier ?? []).filter((id): id is string => !!id).map((id) => id.toLowerCase()))
      for (const id of await loadActiveHrAdminEmpIds(tenantId)) if (!earlier.has(id)) push(id)
    }
  } catch {
    /* 通知盡力而為 */
  }
  return out
}
