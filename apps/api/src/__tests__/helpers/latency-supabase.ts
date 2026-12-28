import { fake, fakeSupabaseModule } from "./fake-supabase.js"

/**
 * 讓每個查詢各自延遲不同時間才回來（固定種子，每次都一樣）：並行處理時回來的先後會打亂，用來驗證「結果與回應順序
 * 不受先後影響」。`latency.missing` 列出的「表.欄位」視為還沒套遷移：select 到就回 42703。
 *
 * 用法：vi.mock("../lib/supabase.js", async () => (await import("./helpers/latency-supabase.js")).latencySupabaseModule())
 */
export const latency = {
  missing: new Set<string>(),
  /** 目前同時在跑的查詢數、最高紀錄。 */
  running: 0,
  peak: 0,
  seed: 7,
  reset() {
    this.missing.clear()
    this.running = this.peak = 0
    this.seed = 7
  },
}

async function delayed<T>(run: () => PromiseLike<T>): Promise<T> {
  latency.seed = (latency.seed * 1103515245 + 12345) % 2147483648
  latency.peak = Math.max(latency.peak, ++latency.running)
  try {
    await new Promise((r) => setTimeout(r, latency.seed % 4))
    return await run()
  } finally {
    latency.running -= 1
  }
}

function from(table: string) {
  const builder = fake.from(table)
  let missing: string | undefined
  const failure = () => ({ data: null, error: { code: "42703", message: `column ${table}.${missing} does not exist` } })
  const select = builder.select
  builder.select = (cols?: string, opts?: unknown) => {
    missing = (cols ?? "").split(",").map((c) => c.trim()).find((c) => latency.missing.has(`${table}.${c}`))
    return (select as (c?: string, o?: unknown) => typeof builder)(cols, opts)
  }
  for (const method of ["maybeSingle", "single"] as const) {
    const run = builder[method]
    builder[method] = () => delayed(async () => (missing ? failure() : run())) as never
  }
  const settle = builder.then
  builder.then = (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
    delayed(async () => (missing ? failure() : new Promise((ok, no) => settle(ok, no)))).then(resolve, reject)
  return builder
}

export function latencySupabaseModule() {
  const base = fakeSupabaseModule()
  return { ...base, supabaseAdmin: { ...base.supabaseAdmin, from } }
}
