import { supabaseAdmin } from "../lib/supabase.js"
import { isMissingTableError } from "../lib/schema-compat.js"
import { fetchAllPages, selectAllPages } from "../lib/select-all-pages.js"
import { loadLiveProjectIds } from "./project-task-reminders.js"

/**
 * 每日待辦摘要（2026-12-27 業主方向：自動結算＋主動提醒＋人只處理例外）。
 * 每天彙總各角色的例外事項，發站內通知給該角色在職者（同日同角色去重）：
 *   HR：待審請假、資料異動待審、試用期將滿（到職滿 3 個月前 14 天）、證照 30 天內到期、合約 30 天內到期
 *   會計：7 天內要請款未請、已請款逾 30 天未收款
 *   總務：等客戶逾 3 天／逾期專案任務（全公司筆數）
 *   老闆：以上全部合計
 * 還沒建立的表（未套 migration）計 0；**其他查詢錯誤一律往上丟**，不可當成 0 讓人以為沒事。沒有例外就不發（不吵人）。
 * 專案相關筆數不含已刪除／已封存的專案；請款不含公會代墊（guild_advance）。
 */

export interface DigestItem { label: string; count: number }
export interface RoleDigest { role: string; items: DigestItem[]; total: number }

const day = (offset: number) => new Date(Date.now() + 8 * 3600_000 + offset * 86400_000).toISOString().slice(0, 10)

async function count(table: string, build: (q: any) => any): Promise<number> {
  const { count: n, error } = await build(supabaseAdmin.from(table).select("id", { count: "exact" })).limit(1)
  if (error) {
    if (isMissingTableError(error)) return 0
    throw new Error(`daily digest (${table}): ${error.message}`)
  }
  return n ?? 0
}

/** 屬於「還在進行（沒刪除、沒封存）的專案」的筆數；請款另排除公會代墊。 */
async function countInProjects(table: "project_billings" | "project_tasks", projects: Set<string>, build: (q: any) => any): Promise<number> {
  const cols = table === "project_billings" ? "id, project_id, kind" : "id, project_id"
  const { data, error } = await fetchAllPages<{ id: string; project_id: string; kind?: string | null }>(
    (from, to) => build(supabaseAdmin.from(table).select(cols)).is("deleted_at", null).order("id", { ascending: true }).range(from, to),
    `daily digest (${table})`,
  )
  if (error) {
    if (isMissingTableError(error)) return 0
    throw new Error(`daily digest (${table}): ${error.message}`)
  }
  return data.filter((r) => projects.has(r.project_id) && r.kind !== "guild_advance").length
}

export async function collectDailyDigest(tenantId: string): Promise<RoleDigest[]> {
  const today = day(0)
  const projects = await loadLiveProjectIds(tenantId)
  const [
    pendingLeave, pendingProfile, certExpiring,
    billingDue, receiptOverdue, taskOverdue, taskWaiting,
  ] = await Promise.all([
    count("leave_requests", (q) => q.eq("tenant_id", tenantId).eq("status", "pending")),
    count("profile_change_requests", (q) => q.eq("tenant_id", tenantId).eq("status", "pending")),
    count("employee_certifications", (q) => q.eq("tenant_id", tenantId).gte("expiry_date", today).lte("expiry_date", day(30))),
    countInProjects("project_billings", projects, (q) => q.eq("tenant_id", tenantId).is("billed_on", null).lte("planned_on", day(7))),
    countInProjects("project_billings", projects, (q) => q.eq("tenant_id", tenantId).not("billed_on", "is", null).is("received_on", null).lt("billed_on", day(-30))),
    countInProjects("project_tasks", projects, (q) => q.eq("tenant_id", tenantId).neq("status", "done").neq("status", "cancelled").lt("due_on", today)),
    countInProjects("project_tasks", projects, (q) => q.eq("tenant_id", tenantId).eq("status", "waiting_client").lt("waiting_since", new Date(Date.now() - 3 * 86400_000).toISOString())),
  ])
  // 試用期將滿：到職日落在「3 個月前 ±14 天」窗內
  const probation = await count("employees", (q) => q.eq("tenant_id", tenantId).eq("status", "active")
    .gte("hire_date", day(-104)).lte("hire_date", day(-76)))

  const mk = (role: string, items: DigestItem[]): RoleDigest => {
    const kept = items.filter((i) => i.count > 0)
    return { role, items: kept, total: kept.reduce((s, i) => s + i.count, 0) }
  }
  const hr = mk("hr_admin", [
    { label: "待審請假", count: pendingLeave },
    { label: "員工資料異動待審", count: pendingProfile },
    { label: "試用期將滿（要確認是否通過）", count: probation },
    { label: "證照 30 天內到期", count: certExpiring },
  ])
  const acc = mk("accountant", [
    { label: "7 天內要請款（未請）", count: billingDue },
    { label: "已請款逾 30 天未收款", count: receiptOverdue },
  ])
  const ga = mk("general_affairs", [
    { label: "逾期專案任務", count: taskOverdue },
    { label: "等客戶逾 3 天", count: taskWaiting },
  ])
  const boss = mk("platform_admin", [...hr.items, ...acc.items, ...ga.items])
  return [hr, acc, ga, boss]
}

export async function runDailyDigest(tenantId: string): Promise<{ queued: number; digests: RoleDigest[] }> {
  const digests = await collectDailyDigest(tenantId)
  const today = day(0)
  const sent = await selectAllPages<{ employee_id: string; payload: { role?: string } | null }>(
    (from, to) => supabaseAdmin.from("notifications").select("id, employee_id, payload")
      .eq("tenant_id", tenantId).eq("type", "daily_digest").gte("created_at", `${today}T00:00:00+08:00`)
      .order("id", { ascending: true }).range(from, to),
    "daily digest (sent)",
  )
  const sentKeys = new Set(sent
    .map((n) => `${n.employee_id}:${n.payload?.role}`))
  const rows: Array<Record<string, unknown>> = []
  for (const digest of digests) {
    if (digest.total === 0) continue
    const { data: holders, error: holdersError } = await supabaseAdmin.from("employees").select("id")
      .eq("tenant_id", tenantId).eq("role", digest.role).eq("status", "active")
    if (holdersError) throw new Error(`daily digest (recipients): ${holdersError.message}`)
    for (const h of (holders ?? []) as Array<{ id: string }>) {
      if (sentKeys.has(`${h.id}:${digest.role}`)) continue
      rows.push({
        tenant_id: tenantId, employee_id: h.id, type: "daily_digest",
        title: `今日待辦摘要（${digest.total} 筆要處理）`,
        body: digest.items.map((i) => `${i.label} ${i.count} 筆`).join("；") + "。系統已自動結算其餘事項，這些需要人介入。",
        channel: "inapp", status: "pending",
        payload: { channels: [], role: digest.role, date: today, items: digest.items },
      })
    }
  }
  if (rows.length > 0) {
    const { error } = await supabaseAdmin.from("notifications").insert(rows)
    if (error) throw new Error(error.message)
  }
  return { queued: rows.length, digests }
}
