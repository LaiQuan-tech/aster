import { Router, type NextFunction, type Request, type Response } from "express"
import { requireAuth } from "../middleware/auth.js"
import { requireHrAdmin } from "../middleware/role.js"
import { requireTenant } from "../middleware/tenant.js"
import { computeLivePay } from "../services/live-pay.js"
import { PERIOD_RE } from "../services/period-lock.js"

/**
 * 即時薪資（月結發薪頁「即時薪資」欄，2026-12-27）。
 *
 * GET /payroll-periods/:period/live-pay — 用正式結算的同一支引擎與同一份輸入，算出每個人這個月目前的金額。
 * **只算不存**：不寫薪資單、不改資料、不發通知（services/live-pay.ts）。
 * 權限同月結發薪頁（requireHrAdmin：人資、平台管理員）；員工、主管、會計都拿不到。
 *
 * 回 `{ period, state: "current"|"past"|"future", asOf, computedAt, employees: LivePayEmployee[] }`。
 * 未來月份 employees＝[]；period 格式不對 → 400 invalid_period。
 */
export const payrollLiveRouter = Router()

payrollLiveRouter.get(
  "/payroll-periods/:period/live-pay",
  requireAuth,
  requireTenant,
  requireHrAdmin,
  async (req: Request, res: Response, next: NextFunction) => {
    const period = String(req.params.period ?? "")
    if (!PERIOD_RE.test(period)) {
      res.status(400).json({ error: "invalid_period" })
      return
    }
    try {
      res.status(200).json(await computeLivePay(res.locals.tenantId as string, period))
    } catch (err) {
      next(err)
    }
  },
)
