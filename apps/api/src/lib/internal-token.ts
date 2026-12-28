import { timingSafeEqual } from "node:crypto"
import type { Request, Response } from "express"

/** 固定時間比對，避免從回應時間猜出密碼；長度不同直接 false。 */
export function secretsMatch(given: string | null | undefined, expected: string): boolean {
  const a = Buffer.from(given ?? "", "utf8")
  const b = Buffer.from(expected, "utf8")
  return a.length === b.length && timingSafeEqual(a, b)
}

/**
 * 排程端點（/internal/*）守門：INTERNAL_JOB_TOKEN 沒設＝404（對外裝作沒有這條路由）、不符＝401。
 * token 放 `x-internal-job-token` 或 `Authorization: Bearer`。
 */
export function requireInternalToken(req: Request, res: Response): boolean {
  const expected = process.env.INTERNAL_JOB_TOKEN
  if (!expected) {
    res.status(404).json({ error: "not_found" })
    return false
  }
  const token = req.header("x-internal-job-token") ?? req.header("authorization")?.replace(/^Bearer\s+/i, "")
  if (!secretsMatch(token, expected)) {
    res.status(401).json({ error: "unauthorized" })
    return false
  }
  return true
}
