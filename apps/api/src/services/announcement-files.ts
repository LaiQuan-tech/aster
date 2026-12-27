import { columnsExist, tablesExist } from "../lib/schema-compat.js"
import { supabaseAdmin } from "../lib/supabase.js"

/** 公告附加檔／掃描檔可見性／員工打勾（migration 0218）的共用查詢；欄位或表還沒套用時一律回空、不報錯。 */

export const ANNOUNCEMENT_BUCKET = "announcement-sheets"

export const announcementMigrationBody = {
  error: "migration_required",
  migration: "0218",
  message: "這個功能要先套用資料庫更新 0218",
}

export const attachmentsReady = () => tablesExist("announcement_attachments")
export const sheetsHaveVisibility = () => columnsExist("announcement_signature_sheets", "employee_visible")
export const acksHaveCheckedAt = () => columnsExist("announcement_acknowledgements", "checked_at")

export interface AnnouncementFile {
  id: string
  fileName: string
  sizeBytes: number
}

type FileRow = { id: string; version_id: string; file_name: string; size_bytes: number | null }

function byVersion(rows: FileRow[]): Map<string, AnnouncementFile[]> {
  const out = new Map<string, AnnouncementFile[]>()
  for (const r of rows) {
    const list = out.get(r.version_id) ?? []
    list.push({ id: r.id, fileName: r.file_name, sizeBytes: r.size_bytes ?? 0 })
    out.set(r.version_id, list)
  }
  return out
}

/** 各版本的附加檔與「開放給員工看」的簽名掃描檔（只有檔名，不含網址）。 */
export async function filesByVersion(tenantId: string, versionIds: string[]) {
  const empty = new Map<string, AnnouncementFile[]>()
  if (versionIds.length === 0) return { attachments: empty, sheets: empty }
  const [hasAttachments, hasVisibility] = await Promise.all([attachmentsReady(), sheetsHaveVisibility()])
  const [att, sheets] = await Promise.all([
    hasAttachments
      ? supabaseAdmin.from("announcement_attachments").select("id, version_id, file_name, size_bytes")
          .eq("tenant_id", tenantId).in("version_id", versionIds).is("removed_at", null).order("uploaded_at", { ascending: true })
      : null,
    hasVisibility
      ? supabaseAdmin.from("announcement_signature_sheets").select("id, version_id, file_name, size_bytes")
          .eq("tenant_id", tenantId).in("version_id", versionIds).eq("employee_visible", true).order("sheet_no", { ascending: true })
      : null,
  ])
  if (att?.error) throw new Error(`announcement attachments: ${att.error.message}`)
  if (sheets?.error) throw new Error(`announcement sheets: ${sheets.error.message}`)
  return {
    attachments: byVersion((att?.data ?? []) as unknown as FileRow[]),
    sheets: byVersion((sheets?.data ?? []) as unknown as FileRow[]),
  }
}

/** 發新版時把前一版仍有效的附加檔帶到新版（同一個檔、不重傳）。回帶過去的份數。 */
export async function carryAttachments(tenantId: string, fromVersionId: string, toVersionId: string): Promise<number> {
  if (!(await attachmentsReady())) return 0
  const { data, error } = await supabaseAdmin
    .from("announcement_attachments")
    .select("tenant_id, file_name, storage_path, size_bytes, content_type, content_hash, uploaded_by_emp_id, uploaded_at")
    .eq("tenant_id", tenantId)
    .eq("version_id", fromVersionId)
    .is("removed_at", null)
  if (error) throw new Error(`carry attachments (load): ${error.message}`)
  if (!data || data.length === 0) return 0
  const { error: insErr } = await supabaseAdmin.from("announcement_attachments").insert(data.map((r) => ({ ...r, version_id: toVersionId })))
  if (insErr) throw new Error(`carry attachments (insert): ${insErr.message}`)
  return data.length
}

export interface CheckStatus {
  checked: Array<{ employeeId: string; checkedAt: string }>
  /** 在職、還沒打勾的人。 */
  unchecked: string[]
}

/** 打勾盤點：以在職員工為底，含「從沒開過公告、連一列紀錄都沒有」的人。純函式。 */
export function checkStatusOf(
  acks: Array<{ employee_id: string; checked_at?: string | null }>,
  activeIds: Iterable<string>,
): CheckStatus {
  const checked = acks
    .filter((a) => !!a.checked_at)
    .map((a) => ({ employeeId: a.employee_id, checkedAt: a.checked_at as string }))
    .sort((a, b) => a.checkedAt.localeCompare(b.checkedAt))
  const done = new Set(checked.map((c) => c.employeeId))
  return { checked, unchecked: [...activeIds].filter((id) => !done.has(id)) }
}
