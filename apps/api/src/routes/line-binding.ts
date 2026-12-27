import express, { Router, type NextFunction, type Request, type Response } from "express"
import { requireAuth } from "../middleware/auth.js"
import { resolveSelf } from "../middleware/scope.js"
import { requireHrAdmin } from "../middleware/role.js"
import { requireTenant } from "../middleware/tenant.js"
import { tablesExist } from "../lib/schema-compat.js"
import { logger } from "../lib/logger.js"
import { createBindCode, handleBindingEvents, lineBindingStatus, lineNotifyConfig, unbindLine } from "../services/line-binding.js"
import { lineReminderStatus } from "../services/line-reminder-status.js"
import { handleFileEvents, lineFilesConfig, verifyLineSignature } from "../services/line-files.js"

/**
 * LINE 通知自助綁定（services/line-binding.ts）。
 *   POST   /line/notify/webhook     LINE 打進來（驗簽；要原始 body，掛在全站 express.json 之前）
 *                                   與檔案備份共用同一個官方帳號（兩個 SECRET 相同）時，LINE 只會打一個網址：
 *                                   傳來的檔案先照 /line/files/webhook 的流程備份，再看綁定碼
 *   GET    /me/line-binding         { available, bound, addFriendUrl, remind }；環境變數沒設＝available:false
 *   POST   /me/line-binding/code    產生一次性綁定碼 { code, expiresAt, openUrl }；沒設 409 line_not_configured、太頻繁 429
 *   DELETE /me/line-binding         解除綁定
 *   GET    /punch-reminders/line-status  HR：用哪個官方帳號、已綁定人數、未綁定名單、本月則數與額度（不含任何金鑰）
 */
export const lineNotifyWebhookRouter = Router()
export const lineBindingRouter = Router()

lineNotifyWebhookRouter.post(
  "/line/notify/webhook",
  express.raw({ type: "*/*", limit: "1mb" }),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const config = lineNotifyConfig()
      const filesConfig = lineFilesConfig()
      const sharedFiles = config && filesConfig?.channelSecret === config.channelSecret ? filesConfig : null
      // 共用帳號時收檔不能被綁定功能拖累（綁定碼的表還沒建也照樣收檔）。
      if (!config || (!sharedFiles && !(await tablesExist("line_bind_codes")))) {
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
      if (!sharedFiles) {
        res.status(200).json({ ok: true, handled: await handleBindingEvents(body, config) })
        return
      }
      const files = await handleFileEvents(body, sharedFiles)
      let handled = 0
      try {
        if (await tablesExist("line_bind_codes")) handled = await handleBindingEvents(body, config)
      } catch (err) {
        logger.warn({ err }, "line-notify: binding events failed (files already handled)")
      }
      // error＝連登記都沒成功，之後沒有任何重試會撿到 → 不能回 200，讓 LINE 重送（同一則訊息不會重複備份）。
      if (files.results.error) {
        res.status(500).json({ error: "file_events_failed", results: files.results })
        return
      }
      res.status(200).json({ ok: true, handled, received: files.received, results: files.results })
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
    res.status(200).json({ code: r.code, expiresAt: r.expiresAt, openUrl: r.openUrl })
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

lineBindingRouter.get("/punch-reminders/line-status", requireAuth, requireTenant, requireHrAdmin, async (_req: Request, res: Response, next: NextFunction) => {
  try {
    res.status(200).json(await lineReminderStatus(res.locals.tenantId as string))
  } catch (err) {
    next(err)
  }
})
