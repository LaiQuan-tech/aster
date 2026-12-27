import { supabaseAdmin } from "../lib/supabase.js"
import { isMissingColumnError, isMissingTableError } from "../lib/schema-compat.js"

/**
 * 季獎金 → 當月薪資（2026-12-27 業主政策：專案分潤在每一季獎金結算時，
 * 撥款到員工的當月薪資當中——不是獨立給付、不是另外開匯款單）。
 *
 * 接法：獎金批次走完 HR 送審 → 老闆核准後，HR 按「發放」（payRun）當下，
 * 把本批每位員工在每個專案的金額寫成一筆薪資加減項（payroll_adjustments，
 * 課稅、進應發），薪資執行時自動併進該月薪資單，明細逐列看得到
 * 「專案獎金（2026-Q3）· 專案代號 專案名」與金額（季獎金比例制＋每期款
 * 獎金同案合併一列，note 記兩種來源各多少）。
 *
 * 月份歸屬：發放日（paidOn）所在月。若該月已發薪鎖定（period_closes
 * closed）或任一受款員工該月薪資單已定稿，整批順延到下一個可寫的月份
 * （最多順延 12 個月；薪資單定稿的月份不能再塞錢進去，硬寫會讓獎金
 * 靜默不發）。順延時 note 會寫明原發放月。
 *
 * 防重複撥入：payroll_adjustments.bonus_run_id＋project_id（sql/0208）
 * 唯一鍵 (bonus_run_id, employee_id, project_id)，寫入走 upsert
 * ignoreDuplicates——重按發放、併發發放、發放中途失敗後重試，都不會
 * 寫第二份。沖銷批次（kind='reversal'，金額為負）同樣寫入，變成該月
 * 薪資的扣回列；原批與沖銷批是不同 run，各寫各的、淨額歸零。
 *
 * 寫入時機在 payRun 把狀態改 paid「之前」：寫不進去（migration 0208
 * 未套用等）就整批不發放、回 409，不會出現「批次已凍結發放、錢卻沒
 * 進薪資」的狀態；寫入成功但狀態更新失敗時重按發放，唯一鍵擋住重複。
 */

export interface BonusPayrollItemInput {
  projectId: string
  employeeId: string
  amount: number
  projectCode?: string | null
  projectName?: string | null
  /** 'pool'＝季獎金比例制明細；'billing'＝每期款獎金帶入列。 */
  source: "pool" | "billing"
}

export interface BonusPayrollRow {
  employeeId: string
  projectId: string
  label: string
  amount: number
  note: string
}

export interface BonusPayrollResult {
  /** 實際寫入的薪資月份 'YYYY-MM'。 */
  period: string
  /** 發放日所在月（period 不同＝因鎖定／定稿順延）。 */
  paidPeriod: string
  rowCount: number
  employeeCount: number
  total: number
}

const round2 = (n: number) => Math.round(n * 100) / 100

/** 'YYYY-MM-DD' → 'YYYY-MM'。 */
export function bonusPayrollPeriodOf(paidOn: string): string {
  return paidOn.slice(0, 7)
}

export function nextPeriod(period: string): string {
  const [y, m] = period.split("-").map(Number) as [number, number]
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`
}

function projectText(code?: string | null, name?: string | null): string {
  const text = [code, name].map((s) => (s ?? "").trim()).filter(Boolean).join(" ")
  return text || "專案"
}

/**
 * 本批明細 → 薪資加減項列（純函式）：同員工同專案合併一列（季獎金＋
 * 每期款），合計 0 的列不寫（DB 擋 amount=0，也沒必要出現在薪資單）。
 * label 上限 100 字（payroll_adjustments_label_chk），專案名太長截尾。
 */
export function buildBonusPayrollRows(
  run: { label: string; kind: string },
  items: readonly BonusPayrollItemInput[],
  paidPeriod: string,
  period: string,
): BonusPayrollRow[] {
  const byKey = new Map<string, { row: BonusPayrollRow; pool: number; billing: number }>()
  for (const item of items) {
    const amount = round2(Number(item.amount) || 0)
    if (amount === 0) continue
    const key = `${item.employeeId}|${item.projectId}`
    let entry = byKey.get(key)
    if (!entry) {
      const head = run.kind === "reversal" ? `專案獎金沖銷（${run.label}）` : `專案獎金（${run.label}）`
      entry = {
        row: {
          employeeId: item.employeeId,
          projectId: item.projectId,
          label: `${head}· ${projectText(item.projectCode, item.projectName)}`.slice(0, 100),
          amount: 0,
          note: "",
        },
        pool: 0,
        billing: 0,
      }
      byKey.set(key, entry)
    }
    entry.row.amount = round2(entry.row.amount + amount)
    if (item.source === "billing") entry.billing = round2(entry.billing + amount)
    else entry.pool = round2(entry.pool + amount)
  }
  const rows: BonusPayrollRow[] = []
  for (const { row, pool, billing } of byKey.values()) {
    if (row.amount === 0) continue
    const parts: string[] = []
    if (pool !== 0) parts.push(`季獎金分潤 ${pool}`)
    if (billing !== 0) parts.push(`每期款獎金 ${billing}`)
    if (period !== paidPeriod) parts.push(`原發放月 ${paidPeriod} 已鎖定／定稿，順延至 ${period} 薪資`)
    row.note = parts.join("；")
    rows.push(row)
  }
  return rows.sort((a, b) => a.employeeId.localeCompare(b.employeeId) || a.label.localeCompare(b.label))
}

/** migration 0208 未套用（bonus_run_id 欄不存在）——payRun 轉 409，不發放。 */
export class BonusPayrollSchemaError extends Error {
  constructor() {
    super("bonus_payroll_schema_not_ready")
    this.name = "BonusPayrollSchemaError"
  }
}

/** 該月能不能寫加減項：已發薪鎖定、或任一受款人該月薪資單已定稿 → 不能。 */
async function periodWritable(tenantId: string, period: string, employeeIds: readonly string[]): Promise<boolean> {
  const [close, finalized] = await Promise.all([
    supabaseAdmin.from("period_closes").select("status").eq("tenant_id", tenantId).eq("period", period).maybeSingle(),
    supabaseAdmin
      .from("payslips")
      .select("id")
      .eq("tenant_id", tenantId)
      .eq("period", period)
      .eq("status", "finalized")
      .in("employee_id", [...employeeIds])
      .limit(1),
  ])
  if (close.error && !isMissingTableError(close.error)) throw new Error(`bonus-payroll period_closes: ${close.error.message}`)
  if (finalized.error) throw new Error(`bonus-payroll payslips: ${finalized.error.message}`)
  if ((close.data as { status?: string } | null)?.status === "closed") return false
  return ((finalized.data ?? []) as unknown[]).length === 0
}

/**
 * 把一批已核准的獎金寫進薪資加減項（冪等，見檔頭）。回傳實際月份與列數；
 * 本批沒有非零金額 → rowCount 0、不寫任何列（照樣可以發放凍結）。
 */
export async function postBonusRunToPayroll(
  tenantId: string,
  run: { id: string; label: string; kind: string },
  items: readonly BonusPayrollItemInput[],
  paidOn: string,
  actorEmpId: string | null,
): Promise<BonusPayrollResult> {
  const paidPeriod = bonusPayrollPeriodOf(paidOn)
  // 先用 paidPeriod 試算列（note 的順延說明要等月份確定後重組）。
  const probe = buildBonusPayrollRows(run, items, paidPeriod, paidPeriod)
  if (probe.length === 0) return { period: paidPeriod, paidPeriod, rowCount: 0, employeeCount: 0, total: 0 }

  const employeeIds = [...new Set(probe.map((r) => r.employeeId))]
  let period = paidPeriod
  for (let i = 0; i < 12 && !(await periodWritable(tenantId, period, employeeIds)); i++) {
    period = nextPeriod(period)
  }
  if (!(await periodWritable(tenantId, period, employeeIds))) {
    throw new Error(`bonus-payroll: ${paidPeriod} 起連續 12 個月都已鎖定／定稿，獎金無法寫入薪資`)
  }

  const rows = buildBonusPayrollRows(run, items, paidPeriod, period)
  const { error } = await supabaseAdmin.from("payroll_adjustments").upsert(
    rows.map((r) => ({
      tenant_id: tenantId,
      employee_id: r.employeeId,
      period,
      label: r.label,
      amount: r.amount,
      taxable: true,
      related_period: null,
      note: r.note || null,
      created_by_emp_id: actorEmpId,
      bonus_run_id: run.id,
      project_id: r.projectId,
    })),
    { onConflict: "bonus_run_id,employee_id,project_id", ignoreDuplicates: true },
  )
  if (error) {
    if (isMissingColumnError(error) || isMissingTableError(error)) throw new BonusPayrollSchemaError()
    throw new Error(`bonus-payroll upsert: ${error.message}`)
  }
  return {
    period,
    paidPeriod,
    rowCount: rows.length,
    employeeCount: employeeIds.length,
    total: round2(rows.reduce((sum, r) => sum + r.amount, 0)),
  }
}

/**
 * 發放的狀態更新失敗（例如每期分潤在最後一刻被改、DB 觸發器擋下）時，
 * 把剛寫進薪資的列清掉——批次還沒發放，薪資裡不能先有這筆錢，之後
 * 重算重發才不會被唯一鍵卡在舊金額。只清本批來源列；清失敗記 log
 * 不遮蔽原始錯誤（呼叫端照樣回發放失敗）。
 */
export async function removeBonusRunFromPayroll(tenantId: string, runId: string): Promise<void> {
  const { error } = await supabaseAdmin
    .from("payroll_adjustments")
    .delete()
    .eq("tenant_id", tenantId)
    .eq("bonus_run_id", runId)
  if (error && !isMissingColumnError(error) && !isMissingTableError(error)) {
    console.error(`bonus-payroll cleanup after failed pay: ${error.message}`)
  }
}

/**
 * 已發放批次實際寫進哪個月薪資（批次明細頁顯示用）。migration 未套用
 * 或查不到 → null（舊批次在連動上線前發放的，本來就沒有薪資列）。
 */
export async function bonusRunPayrollSummary(
  tenantId: string,
  runId: string,
): Promise<{ periods: string[]; rowCount: number; total: number } | null> {
  const { data, error } = await supabaseAdmin
    .from("payroll_adjustments")
    .select("period, amount")
    .eq("tenant_id", tenantId)
    .eq("bonus_run_id", runId)
    .is("deleted_at", null)
  if (error) {
    if (isMissingColumnError(error) || isMissingTableError(error)) return null
    throw new Error(`bonus-payroll summary: ${error.message}`)
  }
  const rows = (data ?? []) as Array<{ period: string; amount: string | number }>
  if (rows.length === 0) return null
  return {
    periods: [...new Set(rows.map((r) => r.period))].sort(),
    rowCount: rows.length,
    total: round2(rows.reduce((sum, r) => sum + (Number(r.amount) || 0), 0)),
  }
}
