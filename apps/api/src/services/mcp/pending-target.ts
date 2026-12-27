/**
 * 最高風險待確認操作的防誤導（資安複驗 N1）：
 *   • checkPendingBody：body 大小（≤ 8KB）、key 總數（≤ 40）、巢狀深度（≤ 4）限制——做不到逐 route 的 schema 對照，
 *     至少不讓 AI 用一大坨欄位把關鍵改動藏在確認頁看不到的地方。
 *   • dangerFieldsOf：body 裡屬於高敏感的欄位（角色、狀態、銀行帳號、金額、主管、離職日…），確認頁頂端醒目列出。
 *   • describeTarget：先以「使用者本人身分」打該資源的 GET 端點（權限、遮罩照既有 route），讀不到就不建立待確認；
 *     讀得到才從回應組人看得懂的對象摘要（只存在 DB 給確認頁看，不回給 AI；銀行帳號最多末 4 碼）。
 *     沒有對應 GET 的資源回 null（確認頁顯示「無法辨識對象，請小心」）。
 */

import { approvedDiffText, type ApprovedAmountDiff, type DailyWageLeave } from "../payslip-finalize-checks.js"

export const PENDING_BODY_MAX_BYTES = 8 * 1024
export const PENDING_BODY_MAX_KEYS = 40
export const PENDING_BODY_MAX_DEPTH = 4

export function checkPendingBody(body: unknown): string | null {
  if (body === undefined || body === null) return null
  const json = JSON.stringify(body)
  if (Buffer.byteLength(json, "utf8") > PENDING_BODY_MAX_BYTES) return `內容超過 ${PENDING_BODY_MAX_BYTES / 1024}KB，最高風險操作請拆小或改到後台操作`
  let keys = 0
  let tooDeep = false
  const walk = (value: unknown, depth: number) => {
    if (depth > PENDING_BODY_MAX_DEPTH) {
      tooDeep = true
      return
    }
    if (Array.isArray(value)) for (const v of value) walk(v, depth + 1)
    else if (value && typeof value === "object") {
      for (const v of Object.values(value as Record<string, unknown>)) {
        keys += 1
        walk(v, depth + 1)
      }
    }
  }
  walk(body, 1)
  if (tooDeep) return `內容巢狀超過 ${PENDING_BODY_MAX_DEPTH} 層，最高風險操作請改到後台操作`
  if (keys > PENDING_BODY_MAX_KEYS) return `內容欄位超過 ${PENDING_BODY_MAX_KEYS} 個，最高風險操作請拆小或改到後台操作`
  return null
}

/** 權限與金流鍵：一律列出、不受數量上限。 */
const PRIORITY_FIELD_RE = /role|status|bank|account|manager|terminat|amount|salary|user_?id|features|company|payee|pct|password/i
/** 其他值得提醒的鍵：最多列 30 個，超過的只顯示總數。 */
const OTHER_FIELD_RE = /pay|price|total|rate|delete|void|period|paid/i
const OTHER_FIELD_LIMIT = 30

/** body 裡的敏感欄位路徑：權限／金流鍵全部列出；其他提醒鍵最多 30 個，`more`＝沒列出的數量。 */
export function dangerFieldsOf(body: unknown): { fields: string[]; more: number } {
  const priority = new Set<string>()
  const other: string[] = []
  const walk = (value: unknown, path: string) => {
    if (Array.isArray(value)) value.forEach((v, i) => walk(v, `${path}[${i}]`))
    else if (value && typeof value === "object") {
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        const p = path ? `${path}.${k}` : k
        if (PRIORITY_FIELD_RE.test(k)) priority.add(p)
        else if (OTHER_FIELD_RE.test(k)) other.push(p)
        walk(v, p)
      }
    }
  }
  walk(body, "")
  return { fields: [...priority, ...other.slice(0, OTHER_FIELD_LIMIT)], more: Math.max(0, other.length - OTHER_FIELD_LIMIT) }
}

type Row = Record<string, unknown>

/** 以使用者身分打既有 GET 端點（services/mcp/dispatch.ts）；摘要只從它的回應組，自然受權限與遮罩約束。 */
export type UserGet = (path: string, query?: Record<string, unknown>) => Promise<{ status: number; json: unknown }>

export type TargetResult =
  /** body 有給＝待確認操作改存這一份（系統補上使用者會在確認頁看到的內容，不是 AI 送的）。 */
  | { ok: true; summary: string | null; body?: Row }
  /** 使用者讀不到對象（403／404…）：不建立待確認，原樣回錯誤。 */
  | { ok: false; status: number; json: unknown }

/** 銀行帳號最多露末 4 碼。 */
export function maskAccount(value: unknown): string {
  // 快照格式「帳號 戶名」：只取開頭的帳號部分（數字、空白、連字號；全形先轉半形）再遮罩，絕不露戶名（2026-11-16 A2）。
  // 帳號不是數字開頭（例如英文字母開頭）：只取第一段（到第一個空白為止）的數字；沒有數字一律 ****（2026-11-16 第四輪）。
  const text = String(value ?? "").normalize("NFKC").trim()
  if (!text) return "?"
  const lead = /^\d/.test(text) ? (text.match(/^[\s\d\-‐–—]*/)?.[0] ?? "") : (text.split(/\s+/)[0] ?? "")
  const digits = lead.replace(/\D/g, "")
  if (!digits) return "****"
  return digits.length <= 4 ? "****" : `****${digits.slice(-4)}`
}

/**
 * 收款帳號／戶名的描述（驗收第五／六輪）：只認 API 實際接受的駝峰分欄（payeeBankAccountNumber／payeeAccountHolder），
 * 帳號只露末 4 碼。單一字串 payeeBankAccount 不顯示內容（「其他」收款伺服器會回 400 use_split_account_fields；
 * 登錄廠商一律以名冊為準），只提示。
 */
function accountChanges(b: Record<string, unknown>, isVendor: boolean, verb = ""): string[] {
  const sent = b.payeeBankAccount !== undefined || b.payeeBankAccountNumber !== undefined || b.payeeAccountHolder !== undefined
  // 終驗：登錄廠商單的帳戶一律照名冊，AI 送什麼都不採用 → 只顯示「以名冊為準」，不印 AI 送的帳號或戶名。
  if (isVendor) return sent ? ["收款帳號以名冊為準"] : []
  const out: string[] = []
  if (b.payeeBankAccountNumber !== undefined) {
    const a = b.payeeBankAccountNumber
    out.push(typeof a === "string" && a.trim() ? `${verb}收款帳號 ${maskAccount(a)}` : `${verb ? "AI 要清空" : "清空"}收款帳號`)
  }
  if (b.payeeAccountHolder !== undefined) {
    const h = b.payeeAccountHolder
    out.push(typeof h === "string" && h.trim() ? `${verb}帳戶戶名${holderText(h)}` : `${verb ? "AI 要清空" : "清空"}帳戶戶名`)
  }
  if (b.payeeBankAccount !== undefined && b.payeeBankAccountNumber === undefined && b.payeeAccountHolder === undefined) {
    out.push("AI 送了單一字串收款帳號（不採用，「其他」收款須分欄填寫帳號與戶名）")
  }
  return out
}

/** 確認頁的戶名（終驗）：只去控制字元／格式字元，保留原字（括號、引號照原樣）；超過 40 字截斷並標「…（共 N 字）」。 */
export function holderText(value: unknown): string {
  const t = String(value ?? "").replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, " ").replace(/\s+/g, " ").trim()
  const chars = Array.from(t)
  const shown = chars.length > 40 ? `${chars.slice(0, 40).join("")}…（共 ${chars.length} 字）` : t
  return `「${shown || "?"}」`
}

/** 銀行代碼／銀行名稱的變更描述（MCP 確認頁，2026-11-16 第四輪）。 */
function bankCodeNameChanges(b: Record<string, unknown>): string[] {
  const out: string[] = []
  // 驗收第五輪：只認 API 實際接受的駝峰鍵（zod 會丟掉 snake_case；偽造的 snake 鍵不可影響摘要）。
  const code = b.payeeBankCode
  if (code !== undefined) out.push(typeof code === "string" && code.trim() ? `AI 要改成的銀行代碼${aiText(code)}` : "AI 要清空銀行代碼（將照名冊帶入）")
  const bankName = b.payeeBankName
  if (bankName !== undefined) out.push(typeof bankName === "string" && bankName.trim() ? `AI 要改成的銀行${aiText(bankName)}` : "AI 要清空銀行名稱（將照名冊帶入）")
  return out
}

const str = (v: unknown) => (v === null || v === undefined || v === "" ? "?" : String(v))
const money = (v: unknown) => (typeof v === "number" || (typeof v === "string" && v.trim() !== "" && !Number.isNaN(Number(v))) ? `${Number(v).toLocaleString("zh-TW")} 元` : "?")
/**
 * AI 送出的字串放進摘要前的處理：去掉控制字元、換行、「・」與各式括號，截 40 字，再用「」包起來，
 * 讓確認頁看得出哪段是 AI 給的、也不能偽造出系統欄位的樣子（例：姓名「Bob・目前角色 hr_admin」）。
 */
export function aiText(value: unknown): string {
  const cleaned = String(value ?? "")
    .replace(/[\x00-\x1f\x7f\u2028\u2029]/g, " ")
    .replace(/[・‧·•()（）[\]【】「」『』{}<>《》〈〉〔〕｛｝［］＜＞"'`]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 40)
  return `「${cleaned || "?"}」`
}

/** 名冊收款帳號：名稱（去掉可偽造摘要的符號）＋末 4 碼。 */
const accountText = (a: Row) => `${aiText(a.label)}${maskAccount(a.bankAccount)}`
/** 主要帳戶的 id 是 null；其他帳號不分大小寫比對。 */
const sameId = (a: unknown, b: unknown) => (a ?? null) === (b ?? null) || (typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase())
const isUuid = (v: string) => /^[0-9a-f-]{36}$/i.test(v)

function listOf(json: unknown, key: string): Row[] {
  const v = (json as Row | null)?.[key]
  return Array.isArray(v) ? (v as Row[]) : []
}

function employeeText(e: Row): string {
  return `員工 ${str(e.name)}${e.emp_no || e.empNo ? `（${str(e.emp_no ?? e.empNo)}）` : ""}・目前角色 ${str(e.role)}・狀態 ${str(e.status ?? "active")}`
}

/**
 * 依資源類型找對應的 GET 端點、以使用者身分讀，再組摘要。
 *   • GET 非 2xx → { ok: false }（呼叫端不建立待確認，回原錯誤）。
 *   • 沒有對應 GET 的資源 → { ok: true, summary: null }（確認頁顯示「無法辨識對象，請小心」）。
 *   • 只描述「使用者自己送出的內容」的（新增／批次）不讀任何資料。
 * 摘要絕不含完整銀行帳號（maskAccount）。
 */
export async function describeTarget(get: UserGet, method: string, path: string, body: unknown): Promise<TargetResult> {
  const seg = path.toLowerCase().split("/").filter(Boolean)
  const raw = path.split("/").filter(Boolean)
  const id = raw[1] ?? ""
  const b = (body && typeof body === "object" ? body : {}) as Row
  const read = async (p: string, q?: Record<string, unknown>) => {
    const r = await get(p, q)
    return r.status >= 200 && r.status < 300 ? { ok: true as const, json: r.json } : { ok: false as const, status: r.status, json: r.json }
  }
  const fromList = async (listPath: string, key: string, rowId: string, make: (row: Row) => string): Promise<TargetResult> => {
    const r = await read(listPath)
    if (!r.ok) return r
    const row = listOf(r.json, key).find((x) => x.id === rowId)
    return row ? { ok: true, summary: make(row) } : { ok: false, status: 404, json: { error: "not_found" } }
  }

  /** 放款單改用名冊上哪個收款帳號（只露末 4 碼）。沒帶 vendorBankAccountId → 空字串。 */
  const pickedAccount = async (vendorId: unknown): Promise<{ ok: true; text: string } | { ok: false; status: number; json: unknown }> => {
    if (b.vendorBankAccountId === undefined) return { ok: true, text: "" }
    if (typeof vendorId !== "string" || !isUuid(vendorId)) return { ok: true, text: "・AI 指定了收款帳號，但沒有可辨識的廠商" }
    const r = await read(`/vendors/${vendorId}/bank-accounts`)
    if (!r.ok) return r
    const a = listOf(r.json, "accounts").find((x) => sameId(x.id, b.vendorBankAccountId))
    return { ok: true, text: a ? `・AI 要使用的收款帳號：${accountText(a)}` : "・AI 要使用的收款帳號不在這家廠商的名冊上" }
  }

  switch (seg[0]) {
    case "employees": {
      if (!seg[1]) return { ok: true, summary: `新增員工／AI 送出的姓名${aiText(b.name)}${b.role !== undefined ? `／AI 送出的角色${aiText(b.role)}` : ""}` }
      if (!isUuid(id)) return { ok: true, summary: null }
      return fromList("/employees", "employees", id, employeeText)
    }
    case "disbursements": {
      if (seg[1] === "batch-pay") {
        const ids = Array.isArray(b.ids) ? b.ids : Array.isArray(b.disbursementIds) ? b.disbursementIds : []
        return { ok: true, summary: `批次放款／AI 送出的清單 ${ids.length} 張` }
      }
      if (!seg[1]) {
        const picked = await pickedAccount(b.vendorId)
        if (!picked.ok) return picked
        return {
          ok: true,
          summary: `新增放款單／AI 送出的受款人${aiText(b.payeeName)}・金額 ${money(b.amount)}${accountChanges(b, b.payeeKind === "vendor").map((c) => `・${c}`).join("")}${bankCodeNameChanges(b).map((c) => `・${c}`).join("")}${picked.text}`,
        }
      }
      if (!isUuid(id)) return { ok: true, summary: null }
      const r = await read(`/disbursements/${id}`)
      if (!r.ok) return r
      const d = ((r.json as Row)?.disbursement ?? r.json) as Row
      // PATCH 比照 POST（2026-11-16 A2）：把 AI 這次要改成的受款人／收款廠商／收款帳號（遮罩）一併列出。
      const changes: string[] = []
      let pickedText = ""
      if (method.toUpperCase() === "PATCH" && !seg[2]) {
        const name = b.payeeName
        if (name !== undefined) changes.push(`AI 要改成的受款人${aiText(name)}`)
        const kind = b.payeeKind
        if (kind !== undefined) changes.push(`AI 要改成的收款方類型${aiText(kind)}`)
        const vendorId = b.vendorId
        if (vendorId !== undefined) changes.push(vendorId ? "AI 要更換收款廠商" : "AI 要移除收款廠商")
        changes.push(...bankCodeNameChanges(b))
        const effectiveKind = kind !== undefined ? kind : (d.payeeKind ?? d.payee_kind)
        changes.push(...accountChanges(b, effectiveKind === "vendor", "AI 要改成的"))
        const picked = await pickedAccount(vendorId !== undefined ? vendorId : (d.vendorId ?? d.vendor_id))
        if (!picked.ok) return picked
        pickedText = picked.text
      }
      return {
        ok: true,
        summary: `放款單 ${str(d.disbursementNo ?? d.disbursement_no ?? d.id)}・金額 ${money(d.amount)}・受款人 ${str(d.payeeName ?? d.payee_name)}・狀態 ${str(d.status)}${changes.length ? `・${changes.join("・")}` : ""}${pickedText}`,
      }
    }
    case "payroll-periods": {
      if (!/^\d{4}-\d{2}$/.test(id)) return { ok: true, summary: null }
      const r = await read(`/payroll-periods/${id}/checklist`)
      if (!r.ok) return r
      return { ok: true, summary: `發薪期間 ${id}` }
    }
    case "payroll":
      return { ok: true, summary: seg[1] === "run" ? `薪資計算／AI 送出的期間${aiText(b.period)}` : null }
    case "payslips": {
      if (seg[1] === "send-batch") return { ok: true, summary: `批次寄送薪資單／AI 送出的期間${aiText(b.period)}` }
      if (!isUuid(id)) return { ok: true, summary: null }
      // 定案：確認頁要看得到「誰、實發多少、和月表核准時差多少」；使用者按確認＝確認這一份差異，之後金額又變就不會執行。
      if (seg[2] === "finalize") {
        const c = await read(`/payslips/${id}/finalize-check`)
        if (!c.ok) return c
        const { period, status, employeeName, net, blocked, outdated, differences, dailyWageLeave } = c.json as {
          period: string
          status: string
          employeeName: string | null
          net: number | null
          blocked: { error: string; message: string } | null
          outdated: string | null
          differences: ApprovedAmountDiff[]
          dailyWageLeave: DailyWageLeave | null
        }
        if (blocked) return { ok: false, status: 409, json: { error: blocked.error, message: blocked.message } }
        if (outdated) return { ok: false, status: 409, json: { error: "payslip_outdated", message: `${outdated}，請先重新執行 ${period} 的薪資` } }
        const diff = differences[0]
        return {
          ok: true,
          summary: `薪資單 ${str(period)}・${str(employeeName)}・狀態 ${str(status)}・實發 ${money(net)}・${diff ? `⚠ 和出勤月表核准時的金額不同：${approvedDiffText(diff)}` : "和出勤月表核准時的金額沒有差異"}${dailyWageLeave ? `・⚠ 日薪制請假重複扣，多扣 ${money(dailyWageLeave.doubleDeducted)}，本期已補發 ${money(dailyWageLeave.added)}` : ""}`,
          body: { ...(diff ? { confirmApprovedDiff: diff } : {}), ...(dailyWageLeave ? { confirmDailyWageLeave: dailyWageLeave } : {}) },
        }
      }
      const r = await read(`/payslips/${id}`)
      if (!r.ok) return r
      const ps = ((r.json as Row)?.payslip ?? r.json) as Row
      return { ok: true, summary: `薪資單 ${str(ps.period)}・${str(ps.employeeName ?? ps.employee_name ?? ps.employee_id ?? ps.employeeId)}・狀態 ${str(ps.status)}` }
    }
    case "bonus-runs": {
      if (!isUuid(id)) return { ok: true, summary: null }
      const r = await read(`/bonus-runs/${id}`)
      if (!r.ok) return r
      const run = (((r.json as Row)?.run ?? r.json) as Row) ?? {}
      return { ok: true, summary: `獎金批次「${str(run.label ?? run.id)}」・狀態 ${str(run.status)}` }
    }
    case "projects": {
      if (!isUuid(id)) return { ok: true, summary: null }
      const r = await read(`/projects/${id}`)
      if (!r.ok) return r
      const pr = (((r.json as Row)?.project ?? r.json) as Row) ?? {}
      const base = `專案「${str(pr.name ?? pr.id)}」${pr.code ? `（${str(pr.code)}）` : ""}`
      if (seg[2] === "replaced-unpaid-bonus") {
        const verb = b.decision === "include" ? "納入季獎金" : b.decision === "exclude" ? "不納入" : "取消決定"
        return { ok: true, summary: `${base}・舊階段未發獎金 AI 要改成：${verb}（AI 送出的金額 ${money(b.expectedTotal)}）` }
      }
      return { ok: true, summary: base }
    }
    case "vendors": {
      if (!seg[1]) return { ok: true, summary: `新增廠商／AI 送出的名稱${aiText(b.name)}` }
      if (!isUuid(id)) return { ok: true, summary: null }
      if (seg[2] === "bank-accounts") {
        const r = await read(`/vendors/${id}/bank-accounts`)
        if (!r.ok) return r
        const accounts = listOf(r.json, "accounts")
        const named = await fromList("/vendors", "vendors", id, (v) => `廠商「${str(v.name)}」`)
        if (!named.ok) return named
        const bank = [
          ...bankCodeNameChanges({ payeeBankCode: b.bankCode, payeeBankName: b.bankName }).map((x) => x.replace("（將照名冊帶入）", "")),
          ...(b.bankAccount !== undefined ? [`AI 要改成的帳號 ${maskAccount(b.bankAccount)}`] : []),
          ...(b.accountHolder !== undefined ? [`AI 要改成的戶名${holderText(b.accountHolder)}`] : []),
        ]
        if (!raw[3]) return { ok: true, summary: [`${named.summary}・新增收款帳號，AI 送出的名稱${aiText(b.label)}`, ...bank.map((x) => x.replace("改成的", "新增的"))].join("・") }
        const current = accounts.find((x) => sameId(x.id, raw[3]))
        if (!current) return { ok: false, status: 404, json: { error: "not_found" } }
        const parts = [`${named.summary}・收款帳號 ${accountText(current)}`]
        if (seg[4] === "disable") parts.push("AI 要停用這個帳號")
        else {
          parts.push(...bank)
          if (b.label !== undefined) parts.push(`AI 要改成的名稱${aiText(b.label)}`)
          const nowDefault = accounts.find((x) => x.isDefault === true)
          const primary = accounts.find((x) => x.isPrimary === true)
          if (b.isDefault === true) parts.push(`AI 要把預設收款帳號從 ${nowDefault ? accountText(nowDefault) : "?"} 換成 ${accountText(current)}`)
          else if (b.isDefault !== undefined) parts.push(`AI 要取消預設，改回 ${primary ? accountText(primary) : "主要帳戶"}`)
        }
        return { ok: true, summary: parts.join("・") }
      }
      return fromList("/vendors", "vendors", id, (v) => {
        const account = v.bankAccount ?? v.bank_account
        return `廠商「${str(v.name)}」${account ? `・目前收款帳號 ${maskAccount(account)}` : ""}`
      })
    }
    case "salary-adjustments": {
      if (!seg[1]) {
        const empId = typeof b.employeeId === "string" ? b.employeeId : typeof b.employee_id === "string" ? b.employee_id : ""
        if (!isUuid(empId)) return { ok: true, summary: null }
        return fromList("/employees", "employees", empId, (e) => `新增調薪紀錄・${employeeText(e)}`)
      }
      if (!isUuid(id)) return { ok: true, summary: null }
      return fromList("/salary-adjustments", "salary-adjustments", id, (a) => `調薪紀錄（生效日 ${str(a.effectiveDate ?? a.effective_date)}）`)
    }
    case "departments": {
      if (!isUuid(id)) return { ok: true, summary: null }
      return fromList("/departments", "departments", id, (d) => `部門「${str(d.name)}」`)
    }
    case "profile-change-requests": {
      if (!isUuid(id)) return { ok: true, summary: null }
      return fromList("/profile-change-requests", "requests", id, (r) => `員工改資料申請・${str(r.employeeName ?? r.employee_name ?? r.employeeId ?? r.employee_id)}`)
    }
    case "rule-config":
      return { ok: true, summary: "全公司差勤／薪資規則參數" }
    default:
      return { ok: true, summary: null }
  }
}
