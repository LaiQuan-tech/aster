import express, { Router, type Request, type Response, type NextFunction } from "express"
import { z } from "zod"
import { logger } from "../lib/logger.js"
import {
  ackSynced,
  extractFileEvents,
  handleFileEvent,
  lineFilesConfig,
  listPendingSync,
  purgeSynced,
  retryPending,
  SyncAckMismatchError,
  SyncAckNotFoundError,
  tokenFingerprint,
  tokenMatches,
  verifyLineSignature,
  type LineFilesConfig,
} from "../services/line-files.js"

import { handleBindingEvents, lineBindingAvailable, lineNotifyConfig } from "../services/line-binding.js"

/**
 * LINE 官方帳號收檔 → NAS 備份（2026-12-04；說明在 services/line-files.ts 檔頭）。
 *
 *   POST /line/files/webhook             LINE 打進來（x-line-signature 驗簽；要原始 body，所以本 router 掛在
 *                                        app.ts 全站 express.json 與 CORS 之前）
 *   GET  /line-files/sync/pending?limit= NAS 同步程式拉清單（Authorization: Bearer LINE_FILES_SYNC_TOKEN）
 *   POST /line-files/sync/:id/ack        NAS 回報收到 { sha256 }
 *
 * 環境變數沒設齊 → 一律 404，對外裝作沒有這條路（同 internal-cron 的做法）。
 *
 * webhook 在回應之前就把檔案下載、存好：Vercel serverless 回應後程序可能被凍結，先回 200 再背景下載不可靠。
 * 登記那一列是第一步，所以就算這次逾時被砍，NAS 下次輪詢時 retryPending 也會補下載；LINE 重送同一則
 * （message_id 相同）不會重複。
 */
export const lineFilesRouter = Router()

function configOr404(res: Response): LineFilesConfig | null {
  const config = lineFilesConfig()
  if (!config) res.status(404).json({ error: "not_found" })
  return config
}

lineFilesRouter.post(
  "/line/files/webhook",
  express.raw({ type: "*/*", limit: "1mb" }),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const config = configOr404(res)
      if (!config) return
      // express.raw 給 Buffer；保險起見也收字串（某些平台會先把 body 讀成字串）。已被解析成物件就驗不了簽 → 401。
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
      // LINE 後台的「Verify」按鈕送 events: []，照樣回 200。
      const events = extractFileEvents(body)
      const results: Record<string, number> = {}
      for (const event of events) {
        const status = await handleFileEvent(event, config)
        results[status] = (results[status] ?? 0) + 1
      }
      if (events.length) logger.info({ results }, "line-files: webhook processed")
      // 收檔與通知若是同一個官方帳號（secret 相同），LINE 只有一個 webhook 網址 → 收檔全部處理完才順便看綁定訊息；
      // 這段出任何錯都不影響收檔的結果與回應。
      const notify = lineNotifyConfig()
      if (notify && notify.channelSecret === config.channelSecret) {
        try {
          if (await lineBindingAvailable()) await handleBindingEvents(body, notify)
        } catch (err) {
          logger.warn({ err }, "line-files: binding events failed (files already handled)")
        }
      }
      res.status(200).json({ ok: true, received: events.length, results })
    } catch (err) {
      next(err)
    }
  },
)

function syncAuth(req: Request, res: Response): LineFilesConfig | null {
  const config = configOr404(res)
  if (!config) return null
  const expected = process.env.LINE_FILES_SYNC_TOKEN?.trim()
  if (!expected) {
    res.status(404).json({ error: "not_found" })
    return null
  }
  const given = req.header("authorization")?.replace(/^Bearer\s+/i, "")
  if (!tokenMatches(given, expected)) {
    // 排錯用（2026-12-08）：回伺服器端 token 的長度與指紋（sha256 前 8 碼），同步程式印出自己那串的，兩邊對照就知道
    // 是沒重新部署、多貼了引號／空白，還是根本不同串。token 是 256 bit 亂數，8 碼雜湊前綴推不回原文，也幫不了暴力猜測。
    res.status(401).json({ error: "unauthorized", expectedLength: expected.length, expectedFingerprint: tokenFingerprint(expected) })
    return null
  }
  return config
}

lineFilesRouter.get("/line-files/sync/pending", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const config = syncAuth(req, res)
    if (!config) return
    const limitRaw = Number(req.query.limit)
    const limit = Number.isInteger(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 100) : 20
    // 順手維護：重試下載、清雲端。失敗只記 log，不擋 NAS 拿清單。
    let retried = 0
    let purged = 0
    try {
      retried = await retryPending(config)
    } catch (err) {
      logger.warn({ err }, "line-files: retry pending failed")
    }
    try {
      purged = await purgeSynced(config)
    } catch (err) {
      logger.warn({ err }, "line-files: purge failed")
    }
    const files = await listPendingSync(config.tenantId, limit)
    res.status(200).json({ files, retried, purged })
  } catch (err) {
    next(err)
  }
})

const ackSchema = z.object({ sha256: z.string().regex(/^[0-9a-fA-F]{64}$/) })

lineFilesRouter.post(
  "/line-files/sync/:id/ack",
  express.json({ limit: "4kb" }),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const config = syncAuth(req, res)
      if (!config) return
      const id = String(req.params.id)
      if (!z.string().uuid().safeParse(id).success) {
        res.status(400).json({ error: "invalid_id" })
        return
      }
      const parsed = ackSchema.safeParse(req.body)
      if (!parsed.success) {
        res.status(400).json({ error: "invalid_body" })
        return
      }
      const result = await ackSynced(config.tenantId, id, parsed.data.sha256)
      res.status(200).json(result)
    } catch (err) {
      if (err instanceof SyncAckNotFoundError) {
        res.status(404).json({ error: "not_found" })
        return
      }
      if (err instanceof SyncAckMismatchError) {
        res.status(409).json({ error: "sha256_mismatch" })
        return
      }
      next(err)
    }
  },
)
