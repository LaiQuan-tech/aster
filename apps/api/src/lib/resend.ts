/**
 * Resend 寄信的唯一呼叫點。所有要寄 email 的地方（通知投遞、帳號邀請信、
 * 重設密碼信）都走 `sendMail`，之後換供應商只改這一個檔。
 *
 * `RESEND_API_KEY` 未設 → `isMailConfigured()` 為 false；呼叫端據此改走
 * dryRun（不寄信、把連結回給 HR 手動轉交），而不是直接失敗。
 * `NOTIFICATION_EMAIL_FROM` 缺漏則視為設定錯誤，`sendMail` 會 throw。
 */

export interface MailInput {
  to: string | string[]
  subject: string
  text: string
  html?: string
}

export function isMailConfigured(): boolean {
  return !!process.env.RESEND_API_KEY
}

/** 同時寄多封時會碰到 Resend 的每秒請求上限（429＝這封沒有被收下，重送不會變兩封）：等一下再送，最多這幾次。 */
const RATE_LIMIT_RETRIES = 3
const RATE_LIMIT_WAIT_MS = 1_000

/** 429 要等多久：照 Retry-After（秒，上限 2 秒），沒有就 1 秒；加一點隨機避免一起重送。 */
function rateLimitWaitMs(response: Response): number {
  const seconds = Number(response.headers?.get("retry-after"))
  const base = Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 2) * 1_000 : RATE_LIMIT_WAIT_MS
  return base + Math.random() * 300
}

export async function sendMail({ to, subject, text, html }: MailInput): Promise<{ id: string | null }> {
  const apiKey = process.env.RESEND_API_KEY
  const from = process.env.NOTIFICATION_EMAIL_FROM
  if (!apiKey || !from) throw new Error("RESEND_API_KEY or NOTIFICATION_EMAIL_FROM missing")

  const send = () =>
    fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        authorization: `Bearer ${apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ from, to, subject, text, ...(html ? { html } : {}) }),
    })
  let response = await send()
  for (let retry = 0; retry < RATE_LIMIT_RETRIES && response.status === 429; retry += 1) {
    // 每日／每月額度用完也是 429，等再久都不會過 → 不重試，照原本的錯誤回報。
    if (/quota/i.test(await response.clone().text())) break
    await new Promise((resolve) => setTimeout(resolve, rateLimitWaitMs(response)))
    response = await send()
  }
  if (!response.ok) {
    const body = await response.text()
    throw new Error(`Resend ${response.status}: ${body.slice(0, 300)}`)
  }
  const body = (await response.json().catch(() => null)) as { id?: string } | null
  return { id: body?.id ?? null }
}
