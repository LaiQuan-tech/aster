import { supabaseAdmin } from "../lib/supabase.js"

/**
 * I-2 中途加人／改趴數防追溯（2026-12-27；依 0930 會議 L1195、L1897）。
 *
 * 季獎金是累計制：每次都用「累計入帳 × 目前趴數 − 已發」重算（services/bonus-run.ts）。所以案子已經有入帳之後
 * 直接加人、改趴數，新的分法會回頭套到之前的入帳。規則：
 *   • 本案**已有入帳**，而且**已經設定過分潤** → 加有趴數的人、改趴數、移除有趴數的人、改獎金比例／獎金池／
 *     分潤模式一律 409 `share_change_requires_new_stage`，老闆也一樣；要變更請「複製新階段」，原階段的入帳照原分法
 *     結算，新階段的入帳才用新分法。
 *   • 還沒入帳、或入帳了但從來沒設過分潤（初次設定，沒有舊分法可追溯）→ 可以直接設定。
 *   • 加 0% 的成員、換角色、移除 0% 的成員不影響金額，照常可做。
 */
export const SHARE_CHANGE_LOCKED_BODY = {
  error: "share_change_requires_new_stage",
  message: "本案已有入帳，直接加人或改分潤會追溯到之前的入帳。請到「變更歷程」複製新階段，在新階段設定新的分潤；本階段已入帳的部分照原分潤結算。",
} as const

type Num = string | number | null | undefined
const positive = (v: Num) => v !== null && v !== undefined && Number(v) > 0

export type ShareLockProject = { id: string; share_mode: string; bonus_pool?: Num; bonus_rate_pct?: Num }
export type ShareLockMember = { share_pct: Num; share_amount: Num }

/** 純函式：本案是否已設定分潤（有人有份，而且有獎金可分）。 */
export function shareConfigured(project: ShareLockProject, members: readonly ShareLockMember[]): boolean {
  if (project.share_mode === "fixed_amount") return members.some((m) => positive(m.share_amount))
  return (positive(project.bonus_rate_pct) || positive(project.bonus_pool)) && members.some((m) => positive(m.share_pct))
}

/** 要動到分潤前呼叫：true＝已有入帳且已設定分潤，不可直接改。 */
export async function shareChangeLocked(tenantId: string, project: ShareLockProject): Promise<boolean> {
  const [members, receipts] = await Promise.all([
    supabaseAdmin.from("project_members").select("share_pct, share_amount").eq("tenant_id", tenantId).eq("project_id", project.id),
    supabaseAdmin
      .from("project_billings")
      .select("id, received_on, received_amount")
      .eq("tenant_id", tenantId)
      .eq("project_id", project.id)
      .is("deleted_at", null)
      .not("received_on", "is", null)
      .limit(200),
  ])
  if (members.error) throw new Error(`shareChangeLocked (members): ${members.error.message}`)
  if (receipts.error) throw new Error(`shareChangeLocked (billings): ${receipts.error.message}`)
  // 有入帳日、金額 0 的期別（作廢或沖平）不算有入帳；金額沒填的舊資料保守視為有入帳。
  const received = ((receipts.data ?? []) as Array<{ received_amount: Num }>).some((b) => b.received_amount === null || b.received_amount === undefined || Number(b.received_amount) !== 0)
  return received && shareConfigured(project, (members.data ?? []) as ShareLockMember[])
}
