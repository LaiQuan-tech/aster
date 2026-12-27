import { Router, type NextFunction, type Request, type Response } from "express"
import { z } from "zod"
import { manualAmount } from "../lib/money-schema.js"
import { requireAuth } from "../middleware/auth.js"
import { requireHrAdmin } from "../middleware/role.js"
import { resolveSelf } from "../middleware/scope.js"
import { requireTenant } from "../middleware/tenant.js"
import { amendLeaveSettlementAmount, LeaveExpiryError, listLeaveExpiry, settleLeaveExpiry, undoLeaveSettlement } from "../services/annual-leave-expiry.js"
import { PERIOD_RE } from "../services/period-lock.js"

/**
 * 特休到期與未休折現（HR 專用；規則見 services/annual-leave-expiry.ts）。
 *   GET    /leave-expiry                    30 天內到期、已到期未處理的名單與試算，加上處理過的紀錄
 *   POST   /leave-expiry/:balanceId         { action: payout|defer|dismiss, expectedHours, expectedAmount, overrideAmount?, overrideReason?, payrollPeriod?, note? }
 *                                           expectedAmount＝畫面上的系統試算（只用來防畫面過期）；overrideAmount＝人資改成的金額（要附 overrideReason）
 *   PATCH  /leave-expiry/settlements/:id    { amount: number|null, reason? } 處理後再改折現金額；amount=null＝還原成系統試算
 *   DELETE /leave-expiry/settlements/:id    取消處理
 */
export const leaveExpiryRouter = Router()

const uuid = z.string().uuid()
const settleSchema = z.object({
  action: z.enum(["payout", "defer", "dismiss"]),
  expectedHours: z.number().positive(),
  expectedAmount: z.number().nullable(),
  overrideAmount: manualAmount({ positive: true }).nullish(),
  overrideReason: z.string().trim().max(300).nullish(),
  payrollPeriod: z.string().regex(PERIOD_RE).optional(),
  note: z.string().trim().max(300).nullish(),
})
const amendSchema = z.object({
  amount: manualAmount({ positive: true }).nullable(),
  reason: z.string().trim().max(300).nullish(),
})

const hr = [requireAuth, requireTenant, requireHrAdmin] as const

const handle = (run: (req: Request, res: Response, tenantId: string) => Promise<void>) => async (req: Request, res: Response, next: NextFunction) => {
  try {
    await run(req, res, res.locals.tenantId as string)
  } catch (err) {
    if (err instanceof LeaveExpiryError) res.status(err.status).json({ error: err.code, message: err.message })
    else next(err)
  }
}
const actorOf = async (req: Request, tenantId: string) => (req.auth?.userId ? ((await resolveSelf(tenantId, req.auth.userId))?.id ?? null) : null)

leaveExpiryRouter.get("/leave-expiry", ...hr, handle(async (_req, res, tenantId) => void res.json(await listLeaveExpiry(tenantId))))

leaveExpiryRouter.post(
  "/leave-expiry/:balanceId",
  ...hr,
  handle(async (req, res, tenantId) => {
    const id = uuid.safeParse(req.params.balanceId)
    const body = settleSchema.safeParse(req.body)
    if (!id.success || !body.success) {
      res.status(400).json({ error: "invalid_body", ...(body.success ? {} : { details: body.error.flatten() }) })
      return
    }
    res.status(201).json(await settleLeaveExpiry({ tenantId, balanceId: id.data, ...body.data, actorEmpId: await actorOf(req, tenantId) }))
  }),
)

leaveExpiryRouter.patch(
  "/leave-expiry/settlements/:id",
  ...hr,
  handle(async (req, res, tenantId) => {
    const id = uuid.safeParse(req.params.id)
    const body = amendSchema.safeParse(req.body)
    if (!id.success || !body.success) {
      res.status(400).json({ error: "invalid_body", ...(body.success ? {} : { details: body.error.flatten() }) })
      return
    }
    res.json(await amendLeaveSettlementAmount({ tenantId, id: id.data, ...body.data, actorEmpId: await actorOf(req, tenantId) }))
  }),
)

leaveExpiryRouter.delete(
  "/leave-expiry/settlements/:id",
  ...hr,
  handle(async (req, res, tenantId) => {
    const id = uuid.safeParse(req.params.id)
    if (!id.success) {
      res.status(400).json({ error: "invalid_id" })
      return
    }
    await undoLeaveSettlement(tenantId, id.data, await actorOf(req, tenantId))
    res.status(204).end()
  }),
)
