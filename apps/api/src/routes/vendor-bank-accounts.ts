import { Router, type NextFunction, type Request, type Response } from "express"
import { z } from "zod"
import { requireAuth } from "../middleware/auth.js"
import { requireFinance } from "../middleware/role.js"
import { resolveSelf } from "../middleware/scope.js"
import { requireTenant } from "../middleware/tenant.js"
import { supabaseAdmin } from "../lib/supabase.js"
import { columnsExist } from "../lib/schema-compat.js"
import { exactNameKey, invalidNameMessage } from "../lib/payee-name.js"
import { writeAuditLogStrict } from "../services/audit.js"
import {
  VENDOR_BANK_ACCOUNTS_MIGRATION,
  listVendorBankAccounts,
  loadVendorBankAccount,
  vendorBankAccountsReady,
  type VendorBankAccountRow,
} from "../services/vendor-bank-accounts.js"
import { BankChangeError, createBankChangeRequest, normalizeAccountNumber, pendingBankChanges, type BankFields } from "../services/vendor-bank-change.js"
import { UNSETTLED_DISBURSEMENT_STATUSES } from "../services/vendor-unpaid.js"
import { confirmDistinctReasonOf, duplicateVendorName, invalidVendorName, vendorNameDuplicateBody, vendorNameSimilarBody } from "./vendors.js"

/**
 * 廠商多收款帳號（services/vendor-bank-accounts.ts）。會計與 HR（requireFinance）限定，與名冊帳戶欄位同權限。
 *   GET   /vendors/:id/bank-accounts                       主要帳戶＋額外帳號
 *   POST  /vendors/:id/bank-accounts                       新增 → 202，送雙人覆核，核准後才能收款
 *   PATCH /vendors/:id/bank-accounts/:accountId            標籤、預設；改帳戶欄位 → 送雙人覆核
 *   POST  /vendors/:id/bank-accounts/:accountId/disable    停用（立即生效，不能再收款；要恢復請重新新增）
 * 主要帳戶仍用 PATCH /vendors/:id 修改。
 */
export const vendorBankAccountsRouter = Router()

const guards = [requireAuth, requireTenant, requireFinance] as const
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const label = z.string().trim().min(1).max(40)
const bankShape = {
  bankCode: z.string().trim().max(20).nullish(),
  bankName: z.string().trim().max(80).nullish(),
  /** 只收數字、空白與連字號：放款單的帳號分欄只能存數字。 */
  bankAccount: z.string().trim().min(1).max(60).regex(/^[\d\s-]+$/, "帳號只能有數字、空白與連字號").refine((v) => {
    const n = normalizeAccountNumber(v).length
    return n >= 1 && n <= 40
  }, "帳號長度不正確"),
  accountHolder: z.string().trim().min(1).max(120),
}
const createBody = z.object({ label, ...bankShape, changeReason: z.string().trim().max(500).nullish() })
const patchBody = z
  .object({ label, ...bankShape, isDefault: z.boolean(), changeReason: z.string().trim().max(500).nullish() })
  .partial()

type VendorRow = { id: string; name: string; short_name: string | null } & BankFields & { bank_verified_at?: string | null; bank_changed_at?: string | null }

async function loadVendor(tenantId: string, id: string): Promise<VendorRow | null> {
  if (!UUID_RE.test(id)) return null
  const base = "id, name, short_name, bank_code, bank_name, bank_account, account_holder"
  const cols = (await columnsExist("vendors", "bank_verified_at")) ? `${base}, bank_verified_at` : base
  const { data, error } = await supabaseAdmin.from("vendors").select(cols).eq("tenant_id", tenantId).eq("id", id).is("deleted_at", null).maybeSingle()
  if (error) throw new Error(`vendor bank accounts (vendor): ${error.message}`)
  return (data ?? null) as unknown as VendorRow | null
}

const bankOf = (r: BankFields): BankFields => ({ bank_code: r.bank_code, bank_name: r.bank_name, bank_account: r.bank_account, account_holder: r.account_holder })
const blank = (v: string | null | undefined) => (v?.trim() ? v.trim() : null)

function serialize(row: VendorBankAccountRow, pending: boolean) {
  return {
    id: row.id as string | null,
    isPrimary: false,
    label: row.label,
    bankCode: row.bank_code,
    bankName: row.bank_name,
    bankAccount: row.bank_account,
    accountHolder: row.account_holder,
    isDefault: row.is_default,
    disabled: row.disabled_at !== null,
    verified: row.bank_verified_at !== null,
    changePending: pending,
  }
}

async function accountsResponse(tenantId: string, vendor: VendorRow) {
  const [supported, rows, pendingMap] = await Promise.all([
    vendorBankAccountsReady(),
    listVendorBankAccounts(tenantId, vendor.id),
    pendingBankChanges(tenantId, [vendor.id]),
  ])
  const pending = pendingMap.get(vendor.id.toLowerCase())
  // 新增後被退回／取消的帳號從沒確認過、也沒有內容，不列。
  const extras = rows.filter((r) => !(r.disabled_at && !r.bank_verified_at)).map((r) => serialize(r, pending?.accounts.has(r.id.toLowerCase()) ?? false))
  const primary = {
    id: null as string | null,
    isPrimary: true,
    label: PRIMARY_LABEL,
    bankCode: vendor.bank_code,
    bankName: vendor.bank_name,
    bankAccount: vendor.bank_account,
    accountHolder: vendor.account_holder,
    isDefault: !extras.some((a) => a.isDefault),
    disabled: false,
    // 欄位未套用（0104）＝未知，與放款防線一致不視為未確認。
    verified: vendor.bank_verified_at !== null,
    changePending: pending?.primary ?? false,
  }
  return { supported, accounts: [primary, ...extras] }
}

/** 帳戶戶名：不可見字元／混用字母擋下；與別家名冊廠商相近要說明（與名冊改戶名同一套）。回 false＝已回應。 */
async function checkHolder(req: Request, res: Response, tenantId: string, vendor: VendorRow, holder: string, actorEmpId: string | null): Promise<boolean> {
  const invalid = invalidVendorName({ accountHolder: holder })
  if (invalid) {
    res.status(400).json(invalid)
    return false
  }
  const identity = { name: vendor.name, short_name: vendor.short_name, account_holder: vendor.account_holder }
  const dup = await duplicateVendorName(tenantId, { ...identity, account_holder: holder }, vendor.id, identity)
  if (!dup) return true
  if (dup.kind === "exact") {
    res.status(409).json(vendorNameDuplicateBody(dup.vendors[0]?.name ?? ""))
    return false
  }
  const reason = confirmDistinctReasonOf(req)
  if (!reason) {
    res.status(409).json(vendorNameSimilarBody(dup))
    return false
  }
  await writeAuditLogStrict({
    tenantId,
    tableName: "vendors",
    recordId: vendor.id,
    action: "UPDATE",
    oldRow: identity,
    newRow: { account_holder: holder, confirmDistinctVendor: true, similarVendorIds: dup.vendors.map((v) => v.id), similarVendorNames: dup.vendors.map((v) => v.name), confirmDistinctReason: reason },
    actorEmpId,
    context: "廠商額外收款帳號的戶名與名冊廠商相近（確認為不同公司）",
  })
  return true
}

function duplicateAccount(vendor: VendorRow, rows: readonly VendorBankAccountRow[], account: string, selfId?: string): boolean {
  const n = normalizeAccountNumber(account)
  return [vendor.bank_account, ...rows.filter((r) => !r.disabled_at && r.id !== selfId).map((r) => r.bank_account)].some((v) => normalizeAccountNumber(v) === n)
}

const PENDING_BODY = { error: "vendor_bank_change_pending", message: "此廠商已有一筆收款帳戶變更待覆核，請等覆核完成或取消後再改" }
const PRIMARY_LABEL = "主要帳戶"
/** 帳號標籤：不可冒用「主要帳戶」、不可含不可見字元或混用字母（放款單與覆核畫面靠它辨認帳號）。回 null＝可用。 */
function invalidLabel(value: string): { error: "invalid_account_label"; message: string } | null {
  if (exactNameKey(value) === exactNameKey(PRIMARY_LABEL)) return { error: "invalid_account_label", message: "名稱不可使用「主要帳戶」，請換一個名稱" }
  const message = invalidNameMessage(value)
  return message ? { error: "invalid_account_label", message } : null
}
const DUPLICATE_BODY = { error: "vendor_bank_account_duplicate", message: "這個帳號已在此廠商的帳戶清單中" }

function fail(err: unknown, res: Response, next: NextFunction) {
  if (err instanceof BankChangeError) {
    res.status(err.httpStatus).json({ error: err.code, ...(err.details ?? {}) })
    return
  }
  next(err)
}

async function selfId(req: Request, tenantId: string): Promise<string | null> {
  const userId = req.auth?.userId
  return userId ? ((await resolveSelf(tenantId, userId))?.id ?? null) : null
}

vendorBankAccountsRouter.get("/vendors/:id/bank-accounts", ...guards, async (req: Request, res: Response, next: NextFunction) => {
  const tenantId = res.locals.tenantId as string
  try {
    const vendor = await loadVendor(tenantId, req.params.id as string)
    if (!vendor) {
      res.status(404).json({ error: "not_found" })
      return
    }
    res.status(200).json(await accountsResponse(tenantId, vendor))
  } catch (err) {
    fail(err, res, next)
  }
})

vendorBankAccountsRouter.post("/vendors/:id/bank-accounts", ...guards, async (req: Request, res: Response, next: NextFunction) => {
  const tenantId = res.locals.tenantId as string
  const parsed = createBody.safeParse(req.body)
  if (!parsed.success) {
    res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
    return
  }
  const input = parsed.data
  const badLabel = invalidLabel(input.label)
  if (badLabel) {
    res.status(400).json(badLabel)
    return
  }
  try {
    const vendor = await loadVendor(tenantId, req.params.id as string)
    if (!vendor) {
      res.status(404).json({ error: "not_found" })
      return
    }
    if (!(await vendorBankAccountsReady())) {
      res.status(409).json(VENDOR_BANK_ACCOUNTS_MIGRATION)
      return
    }
    if (!blank(input.bankCode) && !blank(input.bankName)) {
      res.status(400).json({ error: "bank_required", message: "請填銀行名稱或銀行代碼" })
      return
    }
    if ((await pendingBankChanges(tenantId, [vendor.id])).has(vendor.id.toLowerCase())) {
      res.status(409).json(PENDING_BODY)
      return
    }
    if (duplicateAccount(vendor, await listVendorBankAccounts(tenantId, vendor.id), input.bankAccount)) {
      res.status(409).json(DUPLICATE_BODY)
      return
    }
    const actorEmpId = await selfId(req, tenantId)
    if (!(await checkHolder(req, res, tenantId, vendor, input.accountHolder, actorEmpId))) return
    const id = crypto.randomUUID()
    // 帳戶內容不寫進帳號列：核准時才由 DB 函式寫入。
    const { error } = await supabaseAdmin
      .from("vendor_bank_accounts")
      .insert({ id, tenant_id: tenantId, vendor_id: vendor.id, label: input.label, bank_code: null, bank_name: null, bank_account: null, account_holder: null, is_default: false, disabled_at: null, bank_changed_at: null, bank_verified_at: null, bank_verified_by: null, created_by_emp_id: actorEmpId })
    if (error) throw new Error(`POST vendor bank account: ${error.message}`)
    let requestId: string
    try {
      const created = await createBankChangeRequest({
        tenantId,
        vendorId: vendor.id,
        vendorName: vendor.name,
        account: { id, label: input.label },
        requestedByEmpId: actorEmpId,
        before: { bank_code: null, bank_name: null, bank_account: null, account_holder: null },
        after: { bank_code: blank(input.bankCode), bank_name: blank(input.bankName), bank_account: input.bankAccount, account_holder: input.accountHolder },
        reason: blank(input.changeReason),
        context: "POST /vendors/:id/bank-accounts 新增收款帳號 → 送雙人覆核",
      })
      requestId = created.id
    } catch (err) {
      // 申請沒建成就不留下空的帳號列。
      const { error: delErr } = await supabaseAdmin.from("vendor_bank_accounts").delete().eq("tenant_id", tenantId).eq("id", id)
      if (delErr) throw new Error(`POST vendor bank account (rollback): ${delErr.message}`)
      throw err
    }
    res.status(202).json({ id, bankChangeRequest: { id: requestId, status: "pending" }, message: "新帳號已送老闆／平台管理員 覆核，核准後才能用來放款" })
  } catch (err) {
    fail(err, res, next)
  }
})

vendorBankAccountsRouter.patch("/vendors/:id/bank-accounts/:accountId", ...guards, async (req: Request, res: Response, next: NextFunction) => {
  const tenantId = res.locals.tenantId as string
  const parsed = patchBody.safeParse(req.body)
  if (!parsed.success) {
    res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
    return
  }
  const input = parsed.data
  try {
    const loaded = await loadPair(req, res, tenantId)
    if (!loaded) return
    const { vendor, account } = loaded
    const actorEmpId = await selfId(req, tenantId)
    const before = bankOf(account)
    const after: BankFields = {
      bank_code: input.bankCode !== undefined ? blank(input.bankCode) : before.bank_code,
      bank_name: input.bankName !== undefined ? blank(input.bankName) : before.bank_name,
      bank_account: input.bankAccount ?? before.bank_account,
      account_holder: input.accountHolder ?? before.account_holder,
    }
    const bankChanged = (Object.keys(after) as Array<keyof BankFields>).some((k) => (after[k] ?? null) !== (before[k] ?? null))
    if (input.isDefault === true && (!account.bank_verified_at || bankChanged)) {
      res.status(409).json({ error: "vendor_bank_unverified", message: "帳號經老闆／平台管理員 確認後才能設為預設" })
      return
    }
    if (input.label !== undefined && input.label !== account.label) {
      const badLabel = invalidLabel(input.label)
      if (badLabel) {
        res.status(400).json(badLabel)
        return
      }
      // 覆核者是看著名稱核准的：待覆核期間不能改，也不能跟帳戶變更同一次送。
      if ((await pendingBankChanges(tenantId, [vendor.id])).get(vendor.id.toLowerCase())?.accounts.has(account.id.toLowerCase())) {
        res.status(409).json({ ...PENDING_BODY, message: "這個帳號正在等待覆核，覆核完成前不能改名稱" })
        return
      }
      if (bankChanged) {
        res.status(400).json({ error: "label_change_separate", message: "名稱與帳戶內容請分開修改：先存名稱，再送帳戶變更覆核" })
        return
      }
    }
    let requestId: string | null = null
    if (bankChanged) {
      if (!account.bank_verified_at || (await pendingBankChanges(tenantId, [vendor.id])).has(vendor.id.toLowerCase())) {
        res.status(409).json(PENDING_BODY)
        return
      }
      if (!after.bank_code && !after.bank_name) {
        res.status(400).json({ error: "bank_required", message: "請填銀行名稱或銀行代碼" })
        return
      }
      if (!blank(input.changeReason)) {
        res.status(400).json({ error: "change_reason_required", message: "更改收款帳戶請填寫變更原因（會送老闆／平台管理員 覆核）" })
        return
      }
      if (duplicateAccount(vendor, await listVendorBankAccounts(tenantId, vendor.id), after.bank_account ?? "", account.id)) {
        res.status(409).json(DUPLICATE_BODY)
        return
      }
      const { data: open, error: openErr } = await supabaseAdmin
        .from("disbursements")
        .select("id")
        .eq("tenant_id", tenantId)
        .eq("vendor_bank_account_id", account.id)
        .in("status", UNSETTLED_DISBURSEMENT_STATUSES)
        .limit(1)
      if (openErr) throw new Error(`PATCH vendor bank account (open disbursements): ${openErr.message}`)
      if ((open ?? []).length > 0) {
        res.status(409).json({ error: "vendor_has_open_disbursements", message: "仍有未匯款的放款單使用這個帳號，請先作廢或匯款後再更改" })
        return
      }
      if (after.account_holder !== before.account_holder && !(await checkHolder(req, res, tenantId, vendor, after.account_holder ?? "", actorEmpId))) return
      const created = await createBankChangeRequest({
        tenantId,
        vendorId: vendor.id,
        vendorName: vendor.name,
        account: { id: account.id, label: account.label },
        requestedByEmpId: actorEmpId,
        before,
        after,
        reason: blank(input.changeReason),
        context: "PATCH /vendors/:id/bank-accounts 更改收款帳號 → 送雙人覆核",
      })
      requestId = created.id
    }
    const fields: Record<string, unknown> = {}
    if (input.label !== undefined && input.label !== account.label) fields.label = input.label
    if (input.isDefault !== undefined && input.isDefault !== account.is_default) fields.is_default = input.isDefault
    if (Object.keys(fields).length > 0) {
      await writeAuditLogStrict({
        tenantId,
        tableName: "vendor_bank_accounts",
        recordId: account.id,
        action: "UPDATE",
        oldRow: { vendor_id: vendor.id, label: account.label, is_default: account.is_default },
        newRow: { vendor_id: vendor.id, ...fields },
        actorEmpId,
        context: "PATCH /vendors/:id/bank-accounts 標籤／預設帳號",
      })
      // 先清掉原預設（唯一索引一家只能一個）；中途失敗的結果是「沒有額外預設」＝預設主要帳戶。
      if (fields.is_default === true) await updateAccounts(tenantId, vendor.id, { is_default: false }, (q) => q.eq("is_default", true))
      await updateAccounts(tenantId, vendor.id, fields, (q) => q.eq("id", account.id))
    }
    const body = await accountsResponse(tenantId, vendor)
    res.status(requestId ? 202 : 200).json({
      ...body,
      ...(requestId ? { bankChangeRequest: { id: requestId, status: "pending" }, message: "帳號變更已送老闆／平台管理員 覆核，核准後才生效" } : {}),
    })
  } catch (err) {
    fail(err, res, next)
  }
})

vendorBankAccountsRouter.post("/vendors/:id/bank-accounts/:accountId/disable", ...guards, async (req: Request, res: Response, next: NextFunction) => {
  const tenantId = res.locals.tenantId as string
  try {
    const loaded = await loadPair(req, res, tenantId)
    if (!loaded) return
    const { vendor, account } = loaded
    if ((await pendingBankChanges(tenantId, [vendor.id])).get(vendor.id.toLowerCase())?.accounts.has(account.id.toLowerCase())) {
      res.status(409).json({ ...PENDING_BODY, message: "這個帳號正在等待覆核，請先取消或退回申請" })
      return
    }
    await writeAuditLogStrict({
      tenantId,
      tableName: "vendor_bank_accounts",
      recordId: account.id,
      action: "UPDATE",
      oldRow: { vendor_id: vendor.id, label: account.label, disabled: false },
      newRow: { vendor_id: vendor.id, label: account.label, disabled: true },
      actorEmpId: await selfId(req, tenantId),
      context: "POST /vendors/:id/bank-accounts/:accountId/disable 停用收款帳號",
    })
    await updateAccounts(tenantId, vendor.id, { disabled_at: new Date().toISOString(), is_default: false }, (q) => q.eq("id", account.id))
    res.status(200).json(await accountsResponse(tenantId, vendor))
  } catch (err) {
    fail(err, res, next)
  }
})

/** 廠商＋未停用的帳號（同租戶、同廠商）；不成立就回應並回 null。 */
async function loadPair(req: Request, res: Response, tenantId: string): Promise<{ vendor: VendorRow; account: VendorBankAccountRow } | null> {
  const vendor = await loadVendor(tenantId, req.params.id as string)
  if (vendor && !(await vendorBankAccountsReady())) {
    res.status(409).json(VENDOR_BANK_ACCOUNTS_MIGRATION)
    return null
  }
  const accountId = req.params.accountId as string
  const account = vendor && UUID_RE.test(accountId) ? await loadVendorBankAccount(tenantId, vendor.id, accountId) : null
  if (!vendor || !account || account.disabled_at) {
    res.status(404).json({ error: "not_found" })
    return null
  }
  return { vendor, account }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function updateAccounts(tenantId: string, vendorId: string, fields: Record<string, unknown>, narrow: (q: any) => any): Promise<void> {
  const { error } = await narrow(
    supabaseAdmin.from("vendor_bank_accounts").update({ ...fields, updated_at: new Date().toISOString() }).eq("tenant_id", tenantId).eq("vendor_id", vendorId),
  )
  if (error) throw new Error(`vendor_bank_accounts update: ${error.message}`)
}
