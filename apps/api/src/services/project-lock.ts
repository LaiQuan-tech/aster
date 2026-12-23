import type { Response } from "express"

/**
 * 舊階段鎖定（2026-12-10 會議）：專案被複製出的新階段取代並封存後，合約金額、期款、成員與趴數、下包金額都不能再改，
 * 否則新階段的金額（原合約 − 已請款）與已發的獎金會對不回來。
 *
 * 鎖定條件＝`replaced_by_project_id` 有值 **且** `archived_at` 有值。一般手動封存（沒有取代案）不鎖；老闆／平台管理員
 * 取消封存後就解鎖。鎖定後仍可以：已請款或已開票的期款登錄入帳（與撤銷入帳）、修正發票號碼、付下包款、填貼花日期與備註。
 */

export type LockableProject = { archived_at?: string | null; replaced_by_project_id?: string | null }

export function isReplacedLocked(project: LockableProject): boolean {
  return !!project.replaced_by_project_id && !!project.archived_at
}

export const REPLACED_LOCKED_ERROR = "project_replaced_locked"
export const REPLACED_LOCKED_BODY = {
  error: REPLACED_LOCKED_ERROR,
  message:
    "此專案已被新階段取代並封存，合約金額、期款、成員與趴數、下包金額都已鎖定，請到新階段處理。已請款或已開票的期款仍可登錄入帳；若確實要修改，請老闆或平台管理員先取消封存。",
} as const

/** 已鎖定 → 回 409 並回 true；沒鎖 → 回 false。權限檢查之後才呼叫。 */
export function rejectIfLocked(res: Response, project: LockableProject): boolean {
  if (!isReplacedLocked(project)) return false
  res.status(409).json(REPLACED_LOCKED_BODY)
  return true
}
