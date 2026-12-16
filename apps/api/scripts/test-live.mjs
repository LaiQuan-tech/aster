#!/usr/bin/env node
/**
 * npm run test:live —— 在「本機 Supabase」上跑 api 的 live 整合測試。**永遠不碰正式庫。**
 *
 *   1. supabase start（apps/api/test-db/supabase/config.toml，project_id aster-test，需要 Docker）
 *   2. supabase db reset 清成空庫，再依序套 packages/db/migrations/*.sql、packages/db/sql/*.sql
 *      （與 packages/db/scripts/replay-on-pglite.mjs 同順序）
 *   3. 帶 TEST_SUPABASE_URL／TEST_SUPABASE_SERVICE_ROLE_KEY／TEST_SUPABASE_ANON_KEY（本機值）＋
 *      ASTER_LIVE_TESTS=1 跑 vitest；額外參數照傳（例：npm run test:live -- src/__tests__/me.test.ts）
 *
 * 選項（環境變數）：TEST_LIVE_SKIP_RESET=1 → 不 reset、不重套 migrations（庫已備好時加速）。
 * 本機 key 只在程序內傳遞，從不印出。
 */
import { spawnSync } from "node:child_process"
import { readFileSync, readdirSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const here = dirname(fileURLToPath(import.meta.url))
const apiDir = resolve(here, "..")
const workdir = join(apiDir, "test-db")
const dbPkg = resolve(apiDir, "../../packages/db")
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"])

function fail(msg, code = 2) {
  console.error(`[test:live] ${msg}`)
  process.exit(code)
}

function has(cmd, args) {
  const r = spawnSync(cmd, args, { stdio: "ignore" })
  return r.status === 0
}

if (!has("supabase", ["--version"])) fail("找不到 supabase CLI（brew install supabase/tap/supabase）")
if (!has("docker", ["info"])) fail("Docker 沒裝或沒在跑；supabase start 需要 Docker（Docker Desktop／OrbStack／colima 擇一）")

function supabase(args, opts = {}) {
  const r = spawnSync("supabase", [...args, "--workdir", workdir], { encoding: "utf8", stdio: opts.capture ? "pipe" : "inherit" })
  if (r.status !== 0) fail(`supabase ${args.join(" ")} 失敗（exit ${r.status}）${opts.capture ? `：${(r.stderr ?? "").trim().slice(0, 400)}` : ""}`)
  return r.stdout ?? ""
}

console.log("[test:live] 啟動本機 Supabase（aster-test）…")
supabase(["start", "-x", "realtime,imgproxy,postgres-meta,studio,edge-runtime,logflare,vector,supavisor"])

const vars = {}
for (const line of supabase(["status", "-o", "env"], { capture: true }).split("\n")) {
  const m = line.match(/^([A-Z_]+)="?(.*?)"?$/)
  if (m) vars[m[1]] = m[2]
}
const apiUrl = vars.API_URL
const dbUrl = vars.DB_URL
const anonKey = vars.ANON_KEY
const serviceKey = vars.SERVICE_ROLE_KEY
if (!apiUrl || !dbUrl || !anonKey || !serviceKey) fail("supabase status 沒拿到 API_URL／DB_URL／ANON_KEY／SERVICE_ROLE_KEY")
for (const u of [apiUrl, dbUrl]) {
  const host = new URL(u).hostname
  if (!LOCAL_HOSTS.has(host)) fail(`本機 Supabase 位址不是 localhost（${host}），拒絕執行`)
}

if (process.env.TEST_LIVE_SKIP_RESET !== "1") {
  console.log("[test:live] 重置本機庫並套 migrations…")
  supabase(["db", "reset", "--local", "--no-seed"])
  const { default: postgres } = await import("postgres")
  const sql = postgres(dbUrl, { max: 1, onnotice: () => {} })
  const files = [
    ...readdirSync(join(dbPkg, "migrations")).filter((f) => f.endsWith(".sql")).sort().map((f) => join(dbPkg, "migrations", f)),
    ...readdirSync(join(dbPkg, "sql")).filter((f) => f.endsWith(".sql")).sort().map((f) => join(dbPkg, "sql", f)),
  ]
  try {
    for (const f of files) {
      try {
        await sql.unsafe(readFileSync(f, "utf8"))
      } catch (err) {
        fail(`套 ${f.slice(dbPkg.length + 1)} 失敗：${err?.message ?? err}`)
      }
    }
  } finally {
    await sql.end()
  }
  console.log(`[test:live] 已套 ${files.length} 個 migration 檔`)
}

const env = {
  ...process.env,
  TEST_SUPABASE_URL: apiUrl,
  TEST_SUPABASE_SERVICE_ROLE_KEY: serviceKey,
  TEST_SUPABASE_ANON_KEY: anonKey,
  ASTER_LIVE_TESTS: "1",
}
const r = spawnSync("npx", ["vitest", "run", ...process.argv.slice(2)], { cwd: apiDir, env, stdio: "inherit" })
process.exit(r.status ?? 1)
