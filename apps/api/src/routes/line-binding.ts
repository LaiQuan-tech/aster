import express, { Router, type NextFunction, type Request, type Response } from "express"
import { requireAuth } from "../middleware/auth.js"
import { resolveSelf } from "../middleware/scope.js"
import { requireTenant } from "../middleware/tenant.js"
import { createBindCode, handleBindingEvents, lineBindingAvailable, lineBindingStatus, unbindLine } from "../services/line-binding.js"
import { verifyLineSignature } from "../services/line-files.js"

/**
 * LINE 通知自助綁定（services/line-binding.ts）。
 *   POST   /line/notify/webhook     LINE 打進來（驗簽；要原始 body，掛在全站 express.json 之前）
 *   GET    /me/line-binding         { available, bound, addFriendUrl }；環境變數沒設＝available:false
 *   POST   /me/line-binding/code    產生一次性綁定碼 { code, expiresAt }；沒設 409 line_not_configured、太頻繁 429
 *   DELETE /me/line-binding         解除綁定
 */
export const lineNotifyWebhookRouter = Router()
export const lineBindingRouter = Router()

lineNotifyWebhookRouter.post(
  "/line/notify/webhook",
  express.raw({ type: "*/*", limit: "1mb" }),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const config = await lineBindingAvailable()
      if (!config) {
        res.status(404).json({ error: "not_found" })
        return
      }
      const raw = Buffer.isBuffer(req.body) ? req.body : typeof req.body === "string" ? Buffer.from(req.body, "utf8") : Buffer.alloc(0)
      if (!verifyLineSignature(raw, req.header("x-line-signature"), config.channelSecret)) {
        res.status(401).json({ error: "invalid_signature" })
        return
      }
      let body: unknown
      try {
        body = JSON.parse(raw.toString("utf8"))
      } catch {
        res.status(400).json({ error: "invalid_json" })
        return
      }
      res.status(200).json({ ok: true, handled: await handleBindingEvents(body, config) })
    } catch (err) {
      next(err)
    }
  },
)

async function selfOr403(req: Request, res: Response): Promise<string | null> {
  const self = req.auth?.userId ? await resolveSelf(res.locals.tenantId as string, req.auth.userId) : null
  if (!self) res.status(403).json({ error: "not_an_employee" })
  return self?.id ?? null
}

lineBindingRouter.get("/me/line-binding", requireAuth, requireTenant, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const empId = await selfOr403(req, res)
    if (empId) res.status(200).json(await lineBindingStatus(res.locals.tenantId as string, empId))
  } catch (err) {
    next(err)
  }
})

lineBindingRouter.post("/me/line-binding/code", requireAuth, requireTenant, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const empId = await selfOr403(req, res)
    if (!empId) return
    const r = await createBindCode(res.locals.tenantId as string, empId)
    if (!r.ok) {
      res.status(r.error === "too_many_requests" ? 429 : 409).json({ error: r.error })
      return
    }
    res.status(200).json({ code: r.code, expiresAt: r.expiresAt })
  } catch (err) {
    next(err)
  }
})

lineBindingRouter.delete("/me/line-binding", requireAuth, requireTenant, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const empId = await selfOr403(req, res)
    if (!empId) return
    await unbindLine(res.locals.tenantId as string, empId)
    res.status(200).json({ ok: true })
  } catch (err) {
    next(err)
  }
})
