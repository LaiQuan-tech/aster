import type { NextFunction, Request, Response } from "express"
import { implausibleDateMessage } from "@hr/rules"

/** 找出內容裡第一個年份早於 1900 的日期字串（整個字串就是日期才算，備註文字不看）。 */
export function findImplausibleDate(value: unknown, depth = 0): string | null {
  if (typeof value === "string") return value.length >= 10 && value.length <= 40 ? implausibleDateMessage(value) : null
  if (value === null || typeof value !== "object" || depth > 8) return null
  for (const child of Object.values(value)) {
    const message = findImplausibleDate(child, depth + 1)
    if (message) return message
  }
  return null
}

/** 全站防呆（2026-12-27）：寫入內容帶了民國年或不合理年份的日期 → 400，附說明。 */
export function rejectImplausibleDates(req: Request, res: Response, next: NextFunction): void {
  const message = findImplausibleDate(req.body)
  if (message) {
    res.status(400).json({ error: "implausible_date", message })
    return
  }
  next()
}
