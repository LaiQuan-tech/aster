import { appendFileSync } from "node:fs"
import { fake, fakeSupabaseModule } from "./fake-supabase.js"

/**
 * 量「要等幾趟」（2026-12-26 效能）：fake-supabase 是同步回應，看不出查詢是一起發出還是排隊。這裡讓每個查詢都等到
 * 「這一波」一起放行——同一波裡發出的算一次往返，等到前一波結果才發的算下一波。`trips.waves` 記每一波查了哪些表。
 *
 * 用法：vi.mock("../lib/supabase.js", async () => (await import("./helpers/round-trips.js")).tripCountingModule())
 */
const FLUSH_MS = 4

export const trips = {
  waves: [] as string[][],
  reset() {
    this.waves.length = 0
  },
  /** 跑一次並回傳結果與波數。 */
  async count<T>(run: () => Promise<T>): Promise<{ result: T; waves: string[][] }> {
    this.reset()
    const result = await run()
    // 沒有被 await 的預讀也要跑完，才不會算到下一個測試。
    await new Promise((r) => setTimeout(r, FLUSH_MS * 4))
    return { result, waves: this.waves.map((w) => [...w].sort()) }
  },
}

let batch: { labels: string[]; release: Promise<void> } | null = null
function nextWave(label: string): Promise<void> {
  if (!batch) {
    const labels: string[] = []
    trips.waves.push(labels)
    batch = {
      labels,
      release: new Promise((resolve) =>
        setTimeout(() => {
          batch = null
          resolve()
        }, FLUSH_MS),
      ),
    }
  }
  batch.labels.push(label)
  return batch.release
}

function delayedFrom(table: string) {
  const builder = fake.from(table)
  for (const method of ["maybeSingle", "single"] as const) {
    const run = builder[method]
    builder[method] = () => nextWave(table).then(() => run())
  }
  const settle = builder.then
  builder.then = (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
    nextWave(table).then(() => new Promise((ok, no) => settle(ok, no))).then(resolve, reject)
  return builder
}

export function tripCountingModule() {
  const base = fakeSupabaseModule()
  return {
    ...base,
    supabaseAdmin: {
      ...base.supabaseAdmin,
      from: delayedFrom,
      auth: {
        admin: {
          listUsers: async () => {
            await nextWave("auth.listUsers")
            const failure = (fake.db.__list_users_error ?? [])[0]
            if (failure) return { data: null, error: { message: failure.message as string } }
            return { data: { users: fake.db.__list_users ?? [] }, error: null }
          },
        },
      },
    },
  }
}

/** 要看數字與回應內容：ROUND_TRIPS_OUT=/某個/檔案 npx vitest run …（拿來比對改動前後）。 */
export function dumpTrips(label: string, waves: string[][], body: unknown): void {
  if (process.env.ROUND_TRIPS_OUT) appendFileSync(process.env.ROUND_TRIPS_OUT, `${JSON.stringify({ label, trips: waves.length, waves, body })}\n`)
}
