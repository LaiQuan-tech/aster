import { createHash, createHmac } from "node:crypto"
import express, { type NextFunction, type Request, type Response } from "express"
import request from "supertest"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

// 純測試：supabase 換成記憶體版，再補一個記憶體 Storage；LINE API 以 global fetch 假裝。不連任何外部服務。
const storage = vi.hoisted(() => ({ objects: new Map<string, Buffer>(), removed: [] as string[] }))
vi.mock("../lib/supabase.js", async () => {
  const mod = (await import("./helpers/fake-supabase.js")).fakeSupabaseModule()
  return {
    ...mod,
    supabaseAdmin: {
      ...mod.supabaseAdmin,
      storage: {
        from: (bucket: string) => ({
          upload: async (path: string, bytes: Buffer) => (storage.objects.set(`${bucket}/${path}`, bytes), { data: { path }, error: null }),
          remove: async (paths: string[]) => {
            for (const p of paths) storage.objects.delete(`${bucket}/${p}`), storage.removed.push(p)
            return { data: [], error: null }
          },
          createSignedUrls: async (paths: string[]) => ({
            data: paths.map((p) => ({ path: p, signedUrl: `https://storage.test/${bucket}/${p}?token=x`, error: null })),
            error: null,
          }),
        }),
      },
    },
  }
})
vi.mock("../lib/tenant-tz.js", () => ({ getTenantTimezone: async () => "Asia/Taipei" }))

import { lineFilesRouter } from "../routes/line-files.js"
import {
  extensionFor,
  extractFileEvents,
  localStamp,
  nasPathFor,
  safeNameSegment,
  verifyLineSignature,
} from "../services/line-files.js"
import { fake, TENANT_ID } from "./helpers/fake-supabase.js"

/** ⚠️ 全部是明顯的假資料（假 secret、假 token、假 LINE id）。 */
const SECRET = "test-channel-secret"
const SYNC_TOKEN = "test-sync-token"
const ENV = {
  LINE_FILES_CHANNEL_SECRET: SECRET,
  LINE_FILES_CHANNEL_ACCESS_TOKEN: "test-access-token",
  LINE_FILES_TENANT_ID: TENANT_ID,
  LINE_FILES_SYNC_TOKEN: SYNC_TOKEN,
}

const app = express()
app.use(lineFilesRouter)
app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  res.status(500).json({ error: err instanceof Error ? err.message : String(err) })
})

const sign = (body: string) => createHmac("sha256", SECRET).update(body).digest("base64")
const postWebhook = (payload: unknown, signature?: string) => {
  const body = JSON.stringify(payload)
  return request(app)
    .post("/line/files/webhook")
    .set("Content-Type", "application/json")
    .set("x-line-signature", signature ?? sign(body))
    .send(body)
}

// 2026-12-04 15:30:12 台北 ＝ 07:30:12Z
const TS = Date.parse("2026-12-04T07:30:12Z")
const fileEvent = (over: Record<string, unknown> = {}) => ({
  type: "message",
  webhookEventId: "evt-1",
  timestamp: TS,
  source: { type: "group", groupId: "Cgroup000001", userId: "Uuser0000001" },
  message: { id: "msg-1", type: "file", fileName: "報價單 v2.pdf", fileSize: 11 },
  ...over,
})

const FILE_BYTES = Buffer.from("hello-pdf!!")
let lineContent: (id: string) => globalThis.Response
const realFetch = globalThis.fetch

beforeEach(() => {
  fake.reset()
  storage.objects.clear()
  storage.removed.length = 0
  Object.assign(process.env, ENV)
  delete process.env.LINE_FILES_MAX_MB
  delete process.env.LINE_FILES_RETENTION_DAYS
  lineContent = () => new Response(FILE_BYTES, { status: 200, headers: { "content-type": "application/pdf", "content-length": String(FILE_BYTES.length) } })
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input)
    const content = url.match(/api-data\.line\.me\/v2\/bot\/message\/([^/]+)\/content/)
    if (content) return lineContent(decodeURIComponent(content[1]!))
    if (url.includes("/summary")) return Response.json({ groupName: "信義案/工地群組" })
    if (url.includes("/member/") || url.includes("/profile/")) return Response.json({ displayName: "王小明" })
    return realFetch(input as string)
  }) as typeof fetch
})

afterEach(() => {
  globalThis.fetch = realFetch
  for (const key of Object.keys(ENV)) delete process.env[key]
})

describe("純函式", () => {
  it("簽章：對的過、改一個字元或缺簽章就不過", () => {
    const body = Buffer.from('{"events":[]}')
    expect(verifyLineSignature(body, sign(body.toString()), SECRET)).toBe(true)
    expect(verifyLineSignature(Buffer.from('{"events":[1]}'), sign(body.toString()), SECRET)).toBe(false)
    expect(verifyLineSignature(body, undefined, SECRET)).toBe(false)
    expect(verifyLineSignature(body, "short", SECRET)).toBe(false)
  })

  it("只挑檔案／圖片／影片／語音，文字、貼圖、外部內容、非 message 事件略過", () => {
    const events = extractFileEvents({
      events: [
        fileEvent(),
        fileEvent({ message: { id: "t", type: "text", text: "hi" } }),
        fileEvent({ message: { id: "s", type: "sticker" } }),
        fileEvent({ message: { id: "x", type: "image", contentProvider: { type: "external" } } }),
        fileEvent({ message: { id: "i", type: "image", contentProvider: { type: "line" } }, source: { type: "user", userId: "Uabc" } }),
        { type: "follow", source: { type: "user", userId: "Uabc" } },
      ],
    })
    expect(events.map((e) => e.messageId)).toEqual(["msg-1", "i"])
    expect(events[1]).toMatchObject({ sourceType: "user", sourceId: "Uabc", fileName: null })
    expect(extractFileEvents({})).toEqual([])
  })

  it("檔名去掉不合法字元、截長度、空的用預設", () => {
    expect(safeNameSegment('a/b\\c:d*e?"f<g>h|', "x")).toBe("a_b_c_d_e__f_g_h_")
    expect(safeNameSegment("  ..報價單..  ", "x")).toBe("報價單")
    expect(safeNameSegment("", "預設")).toBe("預設")
    expect(safeNameSegment("一二三四五", "x", 3)).toBe("一二三")
  })

  it("副檔名：先看檔名、再看 content-type、最後依類型", () => {
    expect(extensionFor("A.PDF", "image/png", "file")).toBe(".pdf")
    expect(extensionFor(null, "image/png; charset=x", "image")).toBe(".png")
    expect(extensionFor(null, null, "video")).toBe(".mp4")
    expect(extensionFor("沒有副檔名", null, "file")).toBe("")
  })

  it("NAS 路徑：群組與私訊各自分資料夾，時間用租戶時區", () => {
    const local = localStamp("2026-12-04T07:30:12Z", "Asia/Taipei")
    expect(local).toEqual({ month: "2026-12", stamp: "20261204-153012" })
    const common = { senderUserId: "Uuser0000001", local, ext: ".pdf" }
    expect(
      nasPathFor({ ...common, sourceType: "group", sourceId: "Cg", sourceName: "信義案/工地", senderName: "王小明", messageType: "file", fileName: "報價單.pdf" }),
    ).toBe("群組/信義案_工地/2026-12/20261204-153012_王小明_報價單.pdf")
    expect(
      nasPathFor({ ...common, sourceType: "user", sourceId: "Uuser0000001", sourceName: null, senderName: null, messageType: "image", fileName: null, ext: ".jpg" }),
    ).toBe("私訊/使用者-000001/2026-12/20261204-153012_圖片.jpg")
    expect(
      nasPathFor({ ...common, sourceType: "room", sourceId: "Rroom123456", sourceName: null, senderName: "陳", messageType: "audio", fileName: null, ext: ".m4a" }),
    ).toBe("群組/聊天室-123456/2026-12/20261204-153012_陳_語音.m4a")
  })
})

describe("POST /line/files/webhook", () => {
  it("沒設環境變數 → 404（對外裝作沒有）", async () => {
    delete process.env.LINE_FILES_CHANNEL_SECRET
    const res = await postWebhook({ events: [] })
    expect(res.status).toBe(404)
  })

  it("簽章不對 → 401，什麼都不寫", async () => {
    const res = await postWebhook({ events: [fileEvent()] }, sign("別的內容"))
    expect(res.status).toBe(401)
    expect(fake.db.line_file_backups ?? []).toHaveLength(0)
  })

  it("LINE 後台 Verify（events 空）→ 200", async () => {
    const res = await postWebhook({ destination: "U0", events: [] })
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ ok: true, received: 0 })
  })

  it("群組裡傳檔：下載、存進 bucket、記中文 NAS 路徑與 sha256；LINE 重送同一則不重複", async () => {
    const res = await postWebhook({ events: [fileEvent()] })
    expect(res.status).toBe(200)
    expect(res.body.results).toEqual({ stored: 1 })
    const rows = fake.db.line_file_backups!
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      tenant_id: TENANT_ID,
      status: "stored",
      source_name: "信義案/工地群組",
      sender_name: "王小明",
      storage_path: `${TENANT_ID}/2026-12/msg-1.pdf`,
      nas_path: "群組/信義案_工地群組/2026-12/20261204-153012_王小明_報價單 v2.pdf",
      size_bytes: FILE_BYTES.length,
      sha256: createHash("sha256").update(FILE_BYTES).digest("hex"),
      attempts: 1,
    })
    expect(storage.objects.get(`line-file-backups/${TENANT_ID}/2026-12/msg-1.pdf`)).toEqual(FILE_BYTES)

    const again = await postWebhook({ events: [fileEvent()] })
    expect(again.body.results).toEqual({ stored: 1 })
    expect(fake.db.line_file_backups).toHaveLength(1)
  })

  it("下載失敗留 pending，NAS 下次來拉時補下載；LINE 說內容不在了 → skipped 不再試", async () => {
    lineContent = () => new Response("oops", { status: 500 })
    const first = await postWebhook({ events: [fileEvent(), fileEvent({ message: { id: "gone", type: "image" } })] })
    expect(first.body.results).toEqual({ pending: 2 })

    lineContent = (id) =>
      id === "gone" ? new Response("", { status: 404 }) : new Response(FILE_BYTES, { status: 200, headers: { "content-type": "application/pdf" } })
    const sync = await request(app).get("/line-files/sync/pending").set("Authorization", `Bearer ${SYNC_TOKEN}`)
    expect(sync.status).toBe(200)
    expect(sync.body.retried).toBe(1)
    expect(sync.body.files).toHaveLength(1)
    const gone = fake.db.line_file_backups!.find((r) => r.message_id === "gone")!
    expect(gone).toMatchObject({ status: "skipped", attempts: 2 })
    expect(String(gone.last_error)).toContain("404")
  })

  it("超過大小上限 → skipped，記原因", async () => {
    process.env.LINE_FILES_MAX_MB = "0.000001"
    const res = await postWebhook({ events: [fileEvent()] })
    expect(res.body.results).toEqual({ skipped: 1 })
    expect(String(fake.db.line_file_backups![0]!.last_error)).toContain("超過上限")
  })
})

describe("NAS 同步端點", () => {
  it("token 不對 → 401；沒設 token → 404", async () => {
    expect((await request(app).get("/line-files/sync/pending").set("Authorization", "Bearer nope")).status).toBe(401)
    delete process.env.LINE_FILES_SYNC_TOKEN
    expect((await request(app).get("/line-files/sync/pending").set("Authorization", `Bearer ${SYNC_TOKEN}`)).status).toBe(404)
  })

  it("拉清單 → 回報收到（sha 要對）→ 不再出現 → 過保留期清掉雲端檔", async () => {
    await postWebhook({ events: [fileEvent()] })
    const auth = { Authorization: `Bearer ${SYNC_TOKEN}` }
    const list = await request(app).get("/line-files/sync/pending").set(auth)
    expect(list.body.files).toHaveLength(1)
    const item = list.body.files[0]
    expect(item).toMatchObject({ nasPath: "群組/信義案_工地群組/2026-12/20261204-153012_王小明_報價單 v2.pdf" })
    expect(item.downloadUrl).toContain("https://storage.test/line-file-backups/")

    const bad = await request(app).post(`/line-files/sync/${item.id}/ack`).set(auth).send({ sha256: "0".repeat(64) })
    expect(bad.status).toBe(409)
    const ok = await request(app).post(`/line-files/sync/${item.id}/ack`).set(auth).send({ sha256: item.sha256 })
    expect(ok.status).toBe(200)
    expect((await request(app).get("/line-files/sync/pending").set(auth)).body.files).toHaveLength(0)
    expect(storage.removed).toHaveLength(0) // 還在保留期（預設 7 天）

    process.env.LINE_FILES_RETENTION_DAYS = "0"
    const after = await request(app).get("/line-files/sync/pending").set(auth)
    expect(after.body.purged).toBe(1)
    expect(storage.removed).toEqual([`${TENANT_ID}/2026-12/msg-1.pdf`])
    expect(fake.db.line_file_backups![0]!.purged_at).toBeTruthy()
  })

  it("回報不存在的 id → 404；格式不對 → 400", async () => {
    const auth = { Authorization: `Bearer ${SYNC_TOKEN}` }
    expect((await request(app).post("/line-files/sync/00000000-0000-4000-8000-000000000999/ack").set(auth).send({ sha256: "a".repeat(64) })).status).toBe(404)
    expect((await request(app).post("/line-files/sync/not-a-uuid/ack").set(auth).send({ sha256: "a".repeat(64) })).status).toBe(400)
  })
})

describe("打卡提醒沿用同一個官方帳號時，收檔行為不變（2026-12-27）", () => {
  const ON = { punchReminders: { enabled: true, channels: ["line"] } }
  /** 群組檔案、私訊檔案、群組文字（含綁定碼樣子的）、加入群組、一般私訊：回傳收檔的所有結果與打出去的 LINE 請求。 */
  const run = async (features: Record<string, unknown>) => {
    fake.reset()
    storage.objects.clear()
    fake.db.tenants = [{ id: TENANT_ID, status: "active", features }]
    fake.db.line_bind_codes = []
    fake.rpcHandlers.rate_limit_touch = () => ({ data: true, error: null })
    const calls: string[] = []
    const base = globalThis.fetch
    globalThis.fetch = ((input: string, init?: RequestInit) => {
      if (String(input).includes("line.me")) calls.push(String(input))
      return base(input, init)
    }) as typeof fetch
    try {
      const user = { type: "user", userId: `U${"a".repeat(32)}` }
      const group = { type: "group", groupId: "Cgroup000001", userId: user.userId }
      const say = (source: unknown, text: string) => ({ type: "message", replyToken: "rt", timestamp: TS, source, message: { id: "t", type: "text", text } })
      const responses = []
      for (const events of [
        [fileEvent()],
        [fileEvent()], // LINE 重送同一則
        [fileEvent({ source: user, message: { id: "msg-2", type: "image" } }), say(group, "ASTER-2345-6789"), say(group, "大家好")],
        [{ type: "join", replyToken: "rt", source: group }, say(user, "你好")],
      ]) {
        const res = await postWebhook({ events })
        responses.push([res.status, res.body])
      }
      const files = (fake.db.line_file_backups ?? []).map(({ id: _id, created_at: _c, updated_at: _u, ...row }) => row)
      return { responses, files, objects: [...storage.objects.keys()].sort(), calls }
    } finally {
      globalThis.fetch = base
    }
  }

  it("提醒開或關：回應、收檔紀錄、存檔、對 LINE 的請求完全一樣，也不回任何訊息", async () => {
    const off = await run({})
    const on = await run(ON)
    expect(off.files).toHaveLength(2)
    expect(off.files.every((f) => f.status === "stored")).toBe(true)
    expect(on).toEqual(off)
    expect(on.calls.some((u) => u.includes("/reply") || u.includes("/push"))).toBe(false)
  })

  it("綁定那段壞掉（讀設定失敗）→ 檔案照收、照樣回 200", async () => {
    fake.db.tenants = [{ id: TENANT_ID, status: "active", features: ON }]
    fake.injectError({ table: "tenants", action: "select", error: { code: "XX000", message: "boom" } })
    const res = await postWebhook({ events: [fileEvent()] })
    expect([res.status, res.body.results]).toEqual([200, { stored: 1 }])
  })
})
