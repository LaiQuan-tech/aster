/**
 * 記憶體版 supabase（fake-supabase.ts）的 `select("alias:col->a->b")` 支援：PostgREST 的 jsonb 路徑取值
 * （`->` 保留原型別；中途沒有 → null）。月表清單只取快照裡兩個合計值，測試要拿得到真正的值。
 *
 * 用法：vi.mock("../lib/supabase.js", async () =>
 *         (await import("./helpers/json-path-select.js")).withJsonPathSelect((await import("./helpers/fake-supabase.js")).fakeSupabaseModule()))
 */
import { fake, type Row } from "./fake-supabase.js"

const PATH = /[\w]+(?:->[\w]+)+/g

/** 把路徑當成列上的唯讀欄位（不可列舉：整列比對、`*` 都看不到），既有的裁欄程式就讀得到。 */
function definePath(row: Row, path: string): void {
  if (Object.getOwnPropertyDescriptor(row, path)) return
  const [base, ...keys] = path.split("->") as [string, ...string[]]
  Object.defineProperty(row, path, {
    enumerable: false,
    configurable: true,
    get(this: Row) {
      let v: unknown = this[base]
      for (const k of keys) v = v && typeof v === "object" ? (v as Row)[k] : undefined
      return v ?? null
    },
  })
}

export function withJsonPathSelect<M extends { supabaseAdmin: { from: (table: string) => unknown } }>(mod: M): M {
  const original = mod.supabaseAdmin.from
  mod.supabaseAdmin.from = (table: string) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const builder = original(table) as any
    const select = builder.select
    builder.select = (cols?: string, opts?: unknown) => {
      for (const path of cols?.match(PATH) ?? []) for (const row of fake.db[table] ?? []) definePath(row, path)
      return select(cols, opts)
    }
    return builder
  }
  return mod
}
