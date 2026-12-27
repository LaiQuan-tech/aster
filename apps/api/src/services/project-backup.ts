import { createHash } from "node:crypto"
import { supabaseAdmin } from "../lib/supabase.js"
import { logger } from "../lib/logger.js"
import { isMissingTableError } from "../lib/schema-compat.js"
import { todayKey } from "../lib/tz.js"
import { getTenantTimezone } from "../lib/tenant-tz.js"
import { SNAPSHOT_BUCKET } from "./backup-snapshot.js"
import { buildAnnualTable, loadP3Settings } from "./project-application-store.js"
import { annualFilename, annualWorkbookBuffer } from "../lib/xlsx/projects-annual.js"

/**
 * 專案明細每月備份（2026-12-27 業主：專案明細表＝專案筆記本，每個月備份、
 * 備份紀錄要有、隨時調出之前的備份）。
 *
 * 與既有「月度全表快照」（services/backup-snapshot.ts，每月 1 日 06:00、
 * 全系統業務表 .json.gz）分工：那支是災難復原用的全表備份；這支是給人看的
 * **專案明細備份**——每次產生：
 *   • Excel：沿用既有年度總表匯出（buildAnnualTable＋annualWorkbookBuffer），
 *     有專案的每個年度各一份（含封存案，備份要完整）。
 *   • JSON 快照：專案相關各表全列（projects／contracts／billings／副委託／
 *     撥款分配／分潤／記事…），一支 project-details.json，之後可調出檢視。
 *   • manifest.json：範圍、筆數、每檔大小與 sha256。
 * 檔案放既有私有 bucket tenant-snapshots 的
 * {tenantId}/project-backups/{period}/{recordId}/ 底下（共用既有 Storage 模式），
 * 紀錄一列寫 project_backup_records（sql/0207）：何時、自動／手動誰、範圍、
 * 筆數、大小。**沒有刪除功能**：一般使用者（含 HR）不能刪備份，DB 另有
 * no_hard_delete trigger；清理由維護人員依保留政策手動處理。
 *
 * 排程：worker 每月 1 日 06:30（台北）打 POST /internal/project-backups/monthly
 * （apps/worker/src/lib/jobs.ts 的 monthly-project-backup；Railway 手動部署
 * `railway up -s worker -c`）。同月已有 complete 的 auto 紀錄就略過（冪等，
 * 重跑排程不會疊出第二份自動備份；手動備份不受限，每次都新增一筆）。
 * sql/0207 未套用：手動回 project_backup_not_ready、排程略過記 log，不崩。
 */

export const PROJECT_BACKUP_TABLES = [
  "projects",
  "contracts",
  "project_billings",
  "project_subcontracts",
  "project_subcontract_payments",
  "project_members",
  "project_share_adjustments",
  "project_billing_shares",
  "project_documents",
  "disbursement_allocations",
  "disbursements",
  "project_notes",
] as const

export interface ProjectBackupFile {
  name: string
  path: string
  kind: "xlsx" | "json" | "manifest"
  bytes: number
  sha256: string
}

export interface ProjectBackupRecord {
  id: string
  period: string
  trigger: "auto" | "manual"
  createdByEmpId: string | null
  createdByName: string | null
  status: "running" | "complete" | "failed"
  scope: string
  projectCount: number
  totalRows: number
  totalBytes: number
  rowCounts: Record<string, number>
  files: ProjectBackupFile[]
  error: string | null
  createdAt: string
  completedAt: string | null
}

export class ProjectBackupNotReadyError extends Error {
  constructor() {
    super("project_backup_not_ready")
    this.name = "ProjectBackupNotReadyError"
  }
}

const sha256 = (buf: Buffer) => createHash("sha256").update(buf).digest("hex")
export const projectBackupDir = (tenantId: string, period: string, recordId: string) =>
  `${tenantId}/project-backups/${period}/${recordId}`

/** 'YYYY-MM-DD' → 'YYYY-MM'（備份所屬月份）。 */
export const backupPeriodOf = (dateKey: string) => dateKey.slice(0, 7)

type Row = Record<string, unknown>

/** 分頁撈整表（PostgREST max-rows 1000，order by id 穩定翻頁）。表不存在回 null。 */
async function dumpTable(tenantId: string, table: string): Promise<Row[] | null> {
  const rows: Row[] = []
  const pageSize = 1000
  for (let offset = 0; ; offset += pageSize) {
    const { data, error } = await supabaseAdmin
      .from(table)
      .select("*")
      .eq("tenant_id", tenantId)
      .order("id", { ascending: true })
      .range(offset, offset + pageSize - 1)
    if (error) {
      if (isMissingTableError(error)) return null
      throw new Error(`project-backup dump ${table}: ${error.message}`)
    }
    const page = (data ?? []) as Row[]
    rows.push(...page)
    if (page.length < pageSize) break
  }
  return rows
}

async function uploadFile(path: string, body: Buffer, contentType: string): Promise<void> {
  const { error } = await supabaseAdmin.storage
    .from(SNAPSHOT_BUCKET)
    .upload(path, body, { contentType, upsert: true })
  if (error) throw new Error(`project-backup upload ${path}: ${error.message}`)
}

/**
 * 產生一份專案明細備份並寫紀錄。先插 running 紀錄拿到 id（檔案路徑要用），
 * 成功更新 complete＋檔案清單，失敗更新 failed＋error 後再丟出。
 */
export async function runProjectBackup(
  tenantId: string,
  opts: { trigger: "auto" | "manual"; actorEmpId?: string | null },
): Promise<ProjectBackupRecord> {
  const tz = await getTenantTimezone(tenantId).catch(() => "Asia/Taipei")
  const today = todayKey(tz)
  const period = backupPeriodOf(today)

  const insert = await supabaseAdmin
    .from("project_backup_records")
    .insert({
      tenant_id: tenantId,
      period,
      trigger: opts.trigger,
      created_by_emp_id: opts.actorEmpId ?? null,
      status: "running",
      scope: "全專案明細（含封存）",
    })
    .select("*")
    .single()
  if (insert.error) {
    if (isMissingTableError(insert.error)) throw new ProjectBackupNotReadyError()
    throw new Error(`project-backup record insert: ${insert.error.message}`)
  }
  const recordId = String((insert.data as Row).id)
  const dir = projectBackupDir(tenantId, period, recordId)

  try {
    // 1) JSON 快照：專案相關各表全列。
    const tables: Record<string, Row[]> = {}
    const rowCounts: Record<string, number> = {}
    const skipped: string[] = []
    for (const table of PROJECT_BACKUP_TABLES) {
      const rows = await dumpTable(tenantId, table)
      if (rows === null) {
        skipped.push(table)
        continue
      }
      // disbursements 只留有分配到專案的（其餘是一般放款，不屬專案明細）。
      if (table === "disbursements") {
        const used = new Set(
          (tables.disbursement_allocations ?? []).map((a) => String(a.disbursement_id)),
        )
        tables[table] = rows.filter((r) => used.has(String(r.id)))
      } else {
        tables[table] = rows
      }
      rowCounts[table] = tables[table].length
    }
    const projectCount = tables.projects?.length ?? 0
    const totalRows = Object.values(rowCounts).reduce((s, n) => s + n, 0)

    const files: ProjectBackupFile[] = []
    const jsonBuf = Buffer.from(
      JSON.stringify({ tenantId, period, generatedAt: new Date().toISOString(), trigger: opts.trigger, tables }, null, 1),
      "utf8",
    )
    await uploadFile(`${dir}/project-details.json`, jsonBuf, "application/json")
    files.push({
      name: "project-details.json", path: `${dir}/project-details.json`,
      kind: "json", bytes: jsonBuf.length, sha256: sha256(jsonBuf),
    })

    // 2) Excel：沿用既有年度總表匯出，有專案的每個年度各一份（含封存）。
    const years = [...new Set((tables.projects ?? []).map((p) => p.fiscal_year).filter((y): y is number => typeof y === "number"))]
      .sort((a, b) => a - b)
    const settings = await loadP3Settings(tenantId)
    const { data: company } = await supabaseAdmin
      .from("companies")
      .select("name, is_default")
      .eq("tenant_id", tenantId)
      .order("is_default", { ascending: false })
      .limit(1)
      .maybeSingle()
    const companyName = (company?.name as string | undefined) ?? ""
    for (const year of years) {
      const table = await buildAnnualTable(tenantId, year, { sort: "code", includeArchived: true, settings })
      const buffer = await annualWorkbookBuffer(table, { companyName, today, layout: "annual" })
      const name = annualFilename(settings.codeFormat.prefix, table.rocYear)
      await uploadFile(`${dir}/${name}`, buffer, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
      files.push({ name, path: `${dir}/${name}`, kind: "xlsx", bytes: buffer.length, sha256: sha256(buffer) })
    }

    const scope = `全專案明細（含封存）· ${projectCount} 個專案 · 年度總表 Excel${years.length > 0 ? `（${years.join("、")}）` : ""}＋JSON 快照`
    const manifest = {
      tenantId, period, recordId, trigger: opts.trigger,
      generatedAt: new Date().toISOString(), scope, projectCount, totalRows, rowCounts, skippedTables: skipped, files,
    }
    const manifestBuf = Buffer.from(JSON.stringify(manifest, null, 2), "utf8")
    await uploadFile(`${dir}/manifest.json`, manifestBuf, "application/json")
    files.push({
      name: "manifest.json", path: `${dir}/manifest.json`,
      kind: "manifest", bytes: manifestBuf.length, sha256: sha256(manifestBuf),
    })

    const totalBytes = files.reduce((s, f) => s + f.bytes, 0)
    const completedAt = new Date().toISOString()
    const update = await supabaseAdmin
      .from("project_backup_records")
      .update({
        status: "complete", scope, project_count: projectCount,
        total_rows: totalRows, total_bytes: totalBytes,
        row_counts: rowCounts, files, completed_at: completedAt,
      })
      .eq("tenant_id", tenantId)
      .eq("id", recordId)
      .select("*")
      .single()
    if (update.error) throw new Error(`project-backup record update: ${update.error.message}`)
    return toRecord(update.data as Row, null)
  } catch (err) {
    await supabaseAdmin
      .from("project_backup_records")
      .update({ status: "failed", error: err instanceof Error ? err.message : String(err), completed_at: new Date().toISOString() })
      .eq("tenant_id", tenantId)
      .eq("id", recordId)
    throw err
  }
}

/** 同月已有 complete 的自動備份就回那筆（排程冪等）；沒有回 null。 */
export async function findAutoBackup(tenantId: string, period: string): Promise<ProjectBackupRecord | null> {
  const { data, error } = await supabaseAdmin
    .from("project_backup_records")
    .select("*")
    .eq("tenant_id", tenantId)
    .eq("period", period)
    .eq("trigger", "auto")
    .eq("status", "complete")
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle()
  if (error) {
    if (isMissingTableError(error)) throw new ProjectBackupNotReadyError()
    throw new Error(`project-backup findAuto: ${error.message}`)
  }
  return data ? toRecord(data as Row, null) : null
}

function toRecord(row: Row, createdByName: string | null): ProjectBackupRecord {
  return {
    id: String(row.id),
    period: String(row.period),
    trigger: row.trigger === "manual" ? "manual" : "auto",
    createdByEmpId: (row.created_by_emp_id as string | null) ?? null,
    createdByName,
    status: (row.status as ProjectBackupRecord["status"]) ?? "running",
    scope: String(row.scope ?? ""),
    projectCount: Number(row.project_count ?? 0),
    totalRows: Number(row.total_rows ?? 0),
    totalBytes: Number(row.total_bytes ?? 0),
    rowCounts: (row.row_counts as Record<string, number>) ?? {},
    files: (row.files as ProjectBackupFile[]) ?? [],
    error: (row.error as string | null) ?? null,
    createdAt: String(row.created_at),
    completedAt: (row.completed_at as string | null) ?? null,
  }
}

/** 備份紀錄清單（新到舊）。sql/0207 未套用回 available:false，不崩。 */
export async function listProjectBackups(
  tenantId: string,
): Promise<{ available: boolean; records: ProjectBackupRecord[] }> {
  const { data, error } = await supabaseAdmin
    .from("project_backup_records")
    .select("*")
    .eq("tenant_id", tenantId)
    .order("created_at", { ascending: false })
    .limit(200)
  if (error) {
    if (isMissingTableError(error)) return { available: false, records: [] }
    throw new Error(`project-backup list: ${error.message}`)
  }
  const rows = (data ?? []) as Row[]
  const empIds = [...new Set(rows.map((r) => r.created_by_emp_id).filter(Boolean))] as string[]
  const names = new Map<string, string>()
  if (empIds.length > 0) {
    const { data: emps } = await supabaseAdmin
      .from("employees")
      .select("id, name")
      .eq("tenant_id", tenantId)
      .in("id", empIds)
    for (const e of (emps ?? []) as Row[]) names.set(String(e.id), String(e.name))
  }
  return {
    available: true,
    records: rows.map((r) => toRecord(r, r.created_by_emp_id ? (names.get(String(r.created_by_emp_id)) ?? null) : null)),
  }
}

export async function getProjectBackup(tenantId: string, id: string): Promise<ProjectBackupRecord | null> {
  const { data, error } = await supabaseAdmin
    .from("project_backup_records")
    .select("*")
    .eq("tenant_id", tenantId)
    .eq("id", id)
    .maybeSingle()
  if (error) {
    if (isMissingTableError(error)) throw new ProjectBackupNotReadyError()
    throw new Error(`project-backup get: ${error.message}`)
  }
  return data ? toRecord(data as Row, null) : null
}

/** 某份備份某個檔案的短效下載連結（15 分鐘，同既有快照）。檔名必須在紀錄清單裡。 */
export async function signedProjectBackupUrl(
  record: ProjectBackupRecord,
  fileName: string,
): Promise<string | null> {
  const file = record.files.find((f) => f.name === fileName)
  if (!file) return null
  const { data, error } = await supabaseAdmin.storage
    .from(SNAPSHOT_BUCKET)
    .createSignedUrl(file.path, 900, { download: file.name })
  if (error || !data?.signedUrl) throw new Error(`project-backup signed url: ${error?.message ?? "no url"}`)
  return data.signedUrl
}

export interface ProjectBackupView {
  record: ProjectBackupRecord
  generatedAt: string | null
  /** 調出檢視：備份當下的專案清單（一列一案，數字一眼可見）。 */
  projects: Array<{
    id: string
    code: string | null
    name: string
    fiscalYear: number | null
    status: string
    contractTotal: number
    billedTotal: number
    receivedTotal: number
    disbursedTotal: number
    noteCount: number
  }>
  rowCounts: Record<string, number>
}

/** 純函式：JSON 快照內容 → 調出檢視的專案清單（可單元測試）。 */
export function summarizeBackupSnapshot(tables: Record<string, Row[]>): ProjectBackupView["projects"] {
  const sumBy = (rows: Row[] | undefined, key: string, amount: (r: Row) => number) => {
    const map = new Map<string, number>()
    for (const r of rows ?? []) {
      const k = String(r[key] ?? "")
      if (!k) continue
      map.set(k, (map.get(k) ?? 0) + amount(r))
    }
    return map
  }
  const num = (v: unknown) => (typeof v === "number" ? v : typeof v === "string" ? Number(v) || 0 : 0)
  const contracts = sumBy(
    (tables.contracts ?? []).filter((c) => !c.deleted_at && c.doc_type === "contract" && (c.our_role === "contractor" || c.our_role === "both")),
    "project_id", (r) => num(r.amount),
  )
  const billed = sumBy((tables.project_billings ?? []).filter((b) => !b.deleted_at && b.billed_on), "project_id",
    (r) => num(r.billed_amount ?? r.override_amount ?? r.calculated_amount))
  const received = sumBy((tables.project_billings ?? []).filter((b) => !b.deleted_at && b.received_on), "project_id",
    (r) => num(r.received_amount))
  const disbursed = sumBy(tables.disbursement_allocations, "project_id", (r) => num(r.amount))
  const notes = sumBy((tables.project_notes ?? []).filter((n) => !n.deleted_at), "project_id", () => 1)
  return (tables.projects ?? [])
    .filter((p) => !p.deleted_at)
    .map((p) => ({
      id: String(p.id),
      code: (p.code as string | null) ?? null,
      name: String(p.name ?? ""),
      fiscalYear: typeof p.fiscal_year === "number" ? p.fiscal_year : null,
      status: String(p.status ?? ""),
      contractTotal: contracts.get(String(p.id)) ?? 0,
      billedTotal: billed.get(String(p.id)) ?? 0,
      receivedTotal: received.get(String(p.id)) ?? 0,
      disbursedTotal: disbursed.get(String(p.id)) ?? 0,
      noteCount: notes.get(String(p.id)) ?? 0,
    }))
    .sort((a, b) => (a.code ?? a.name).localeCompare(b.code ?? b.name))
}

/** 調出舊備份檢視：下載該份 JSON 快照並整理成專案清單（不必下載檔案自己看）。 */
export async function viewProjectBackup(record: ProjectBackupRecord): Promise<ProjectBackupView> {
  const jsonFile = record.files.find((f) => f.kind === "json")
  if (!jsonFile) throw new Error("project-backup view: no json snapshot in record")
  const { data, error } = await supabaseAdmin.storage.from(SNAPSHOT_BUCKET).download(jsonFile.path)
  if (error || !data) throw new Error(`project-backup view download: ${error?.message ?? "no data"}`)
  const parsed = JSON.parse(await data.text()) as { generatedAt?: string; tables?: Record<string, Row[]> }
  const tables = parsed.tables ?? {}
  logger.info({ recordId: record.id, period: record.period }, "project-backup viewed")
  return {
    record,
    generatedAt: parsed.generatedAt ?? null,
    projects: summarizeBackupSnapshot(tables),
    rowCounts: record.rowCounts,
  }
}
