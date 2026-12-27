import { Router, type NextFunction, type Request, type Response } from "express"
import { z } from "zod"
import { requireAuth } from "../middleware/auth.js"
import { requireTenant } from "../middleware/tenant.js"
import { resolveSelf, type SelfEmployee } from "../middleware/scope.js"
import { actorIsInactive } from "../lib/actor-status.js"
import { DisbursementError } from "../services/disbursements.js"
import { cancelHandlerDraft, createHandlerDraft, draftOptions, listHandlerDrafts, resubmitHandlerDraft } from "../services/disbursement-drafts.js"
import { maskPayeeBank } from "./disbursements.js"

/**
 * 承辦／經理建放款草稿並簽收（規則見 services/disbursement-drafts.ts）。在職員工即可呼叫；
 * 回應一律遮掉收款帳號（maskPayeeBank），也不回待簽人以外的財務資料。
 */
export const disbursementDraftsRouter = Router()

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const signed = z.literal(true, { errorMap: () => ({ message: "請先勾選已確認收到並核對金額" }) })
const createBody = z
  .object({
    payingCompanyId: z.string().uuid(),
    subcontractPaymentId: z.string().uuid().nullish(),
    vendorId: z.string().uuid().nullish(),
    amount: z.number().positive().max(1e12).nullish(),
    purpose: z.string().trim().max(500).nullish(),
    hasInvoice: z.boolean().optional(),
    invoiceNo: z.string().trim().max(40).nullish(),
    confirmNonInstallment: z.boolean().optional(),
    /** 承辦簽收：確認已收到貨／服務、金額正確。 */
    received: signed,
  })
  .strict()
const resubmitBody = z
  .object({
    amount: z.number().positive().max(1e12).optional(),
    purpose: z.string().trim().min(1).max(500).optional(),
    hasInvoice: z.boolean().optional(),
    invoiceNo: z.string().trim().max(40).nullish(),
    received: signed,
  })
  .strict()

function handle(fn: (tenantId: string, self: SelfEmployee, req: Request, res: Response) => Promise<void>) {
  return async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    try {
      const self = req.auth?.userId ? await resolveSelf(tenantId, req.auth.userId) : null
      if (!self || actorIsInactive(self)) {
        res.status(403).json({ error: "not_an_employee" })
        return
      }
      if (req.params.id !== undefined && !UUID_RE.test(req.params.id as string)) {
        res.status(404).json({ error: "not_found" })
        return
      }
      await fn(tenantId, self, req, res)
    } catch (err) {
      if (err instanceof DisbursementError) {
        res.status(err.httpStatus).json({ error: err.code, ...(err.details ?? {}) })
        return
      }
      next(err)
    }
  }
}

const guards = [requireAuth, requireTenant] as const

disbursementDraftsRouter.get(
  "/my/disbursement-drafts",
  ...guards,
  handle(async (tenantId, self, _req, res) => {
    res.status(200).json({ drafts: (await listHandlerDrafts(tenantId, self)).map(maskPayeeBank) })
  }),
)

disbursementDraftsRouter.get(
  "/my/disbursement-drafts/options",
  ...guards,
  handle(async (tenantId, self, _req, res) => {
    res.status(200).json(await draftOptions(tenantId, self))
  }),
)

disbursementDraftsRouter.post(
  "/my/disbursement-drafts",
  ...guards,
  handle(async (tenantId, self, req, res) => {
    const parsed = createBody.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
      return
    }
    const out = await createHandlerDraft(tenantId, self, parsed.data)
    res.status(201).json({ ...out, disbursement: maskPayeeBank(out.disbursement) })
  }),
)

disbursementDraftsRouter.post(
  "/my/disbursement-drafts/:id/resubmit",
  ...guards,
  handle(async (tenantId, self, req, res) => {
    const parsed = resubmitBody.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
      return
    }
    const { received: _received, ...patch } = parsed.data
    const out = await resubmitHandlerDraft(tenantId, self, req.params.id as string, patch)
    res.status(200).json({ ...out, disbursement: maskPayeeBank(out.disbursement) })
  }),
)

disbursementDraftsRouter.post(
  "/my/disbursement-drafts/:id/cancel",
  ...guards,
  handle(async (tenantId, self, req, res) => {
    const out = await cancelHandlerDraft(tenantId, self, req.params.id as string)
    res.status(200).json({ disbursement: maskPayeeBank(out) })
  }),
)
