import { Test } from "supertest"
import { fileURLToPath } from "node:url"
import { dirname, resolve } from "node:path"
import dotenv from "dotenv"
import { afterAll } from "vitest"
import { applyTestDbEnv, installProdFetchGuard, resolveTestDb } from "./helpers/test-db-guard"

// Runs before every test module is imported (configured as a vitest setupFile),
// so modules that build Supabase clients at import time (lib/supabase.ts) see
// real credentials. This file lives at apps/api/src/__tests__/setup.ts → the
// repo root is four levels up.
const __dirname = dirname(fileURLToPath(import.meta.url))
dotenv.config({ path: resolve(__dirname, "../../../../.env") })

// 🔴 測試庫防護（helpers/test-db-guard.ts）：.env 的 SUPABASE_URL／key 是 api 正式執行用的，
// 一律在任何測試模組 import 之前被覆寫——live 測試只准連 TEST_SUPABASE_URL 指的本機／測試庫；
// 沒設就全部 skip；指向正式庫直接 throw。另包一層 fetch，打到正式庫 ref 的請求一律拒絕。
{
  const prodUrl = process.env.SUPABASE_URL
  const decision = resolveTestDb(process.env, prodUrl)
  applyTestDbEnv(process.env, decision)
  installProdFetchGuard()
}

// 整合測試建立的租戶標記為 status='test'，讓 sql/0018 的 no_hard_delete
// trigger 放行本檔案案例結束後的資料清理。正式環境不會設這個變數
// （provisionTenant 另要求 NODE_ENV=test，兩個條件都成立才生效）。
process.env.ASTER_PROVISION_TEST_TENANTS = "true"
// 打卡連按冷卻（services/punch-guard.ts，預設 1 秒）在整合測試關掉：live
// 案例會在幾秒內連打 in → out。要驗冷卻本身的案例自行在單一 it 內暫設後還原。
process.env.PUNCH_COOLDOWN_SECONDS ??= "0"

// ⚠️ 刻意**不**在這裡替測試補 INTERNAL_JOB_TOKEN／ENABLE_INTERNAL_JOBS：
// /internal/* 排程端點是對「所有 active 租戶」跑的（auto-archive、alert-notify、
// daily-settle…），整合測試打的是整個測試庫，開了就等於讓測試對庫裡所有租戶動手。
// 要驗排程邏輯的測試請直接呼叫服務並指定 throwaway 租戶（見 projects.test 的 runJob）。

// 安全網：每個測試檔跑完，清掉測試庫裡殘留的 status='test' 租戶（sql/0037
// purge_test_tenant，只准 test/demo）。各檔自己的 afterAll 照跑；這裡兜住漏網的——
// 沒有這道網，任何一張新表沒被手寫的 teardown 列到，租戶就永遠留在測試庫。
// 只清「本檔自己 provisionTenant 建的」和「created_at 早於 ASTER_TEST_PURGE_STALE_MINUTES
// （預設 30 分鐘）的過期殘留」兩種（helpers/purge.ts）；**不再**清掉庫裡所有 test 租戶——
// 兩個 vitest 程序同時跑（兩個 agent、或本機＋CI）會互相刪掉對方還在用的 throwaway
// 租戶，測試中途爆 403／404（09-22 employees-weak-password-live 對上 projects 實際踩到）。
// 只在 live 模式做；純函式測試檔什麼都不會發生。
afterAll(async () => {
  // 只在 live 模式（TEST_SUPABASE_URL 指向本機／測試庫且通過 test-db-guard）才清
  if (process.env.ASTER_LIVE_DB !== "1") return
  const { purgeLeftoverTestTenants } = await import("./helpers/purge")
  try {
    const { purged, failed, cutoff } = await purgeLeftoverTestTenants()
    if (purged.length > 0) console.log(`[setup] 清掉殘留 test 租戶 ${purged.length} 個（本檔自建或早於 ${cutoff}）：${purged.join("、")}`)
    for (const f of failed) console.warn(`[setup] test 租戶 ${f.id} 清不掉：${f.error}`)
  } catch (err) {
    console.warn(`[setup] purgeLeftoverTestTenants 失敗：${err instanceof Error ? err.message : String(err)}`)
  }
}, 120_000)

// supertest 用 app.listen(0) 開在「::」再連 127.0.0.1。macOS 上別的程式（LINE、Claude…）若已單獨佔住
// 127.0.0.1 的同一個埠，listen 仍會成功，請求卻被那個程式接走 → 隨機出現 404 或 socket hang up。
// 改連 [::1]（同一個「::」監聽），就不會連到只開在 127.0.0.1 的別人。
{
  const proto = (Test as unknown as { prototype: { serverAddress(app: unknown, path: string): string } }).prototype
  const original = proto.serverAddress
  proto.serverAddress = function (app, path) {
    const url = original.call(this, app, path)
    // 測試自己指定開在 127.0.0.1 的不動。
    const bound = (app as { address(): { address?: string } | null }).address()?.address
    return bound === "::" ? url.replace("//127.0.0.1:", "//[::1]:") : url
  }
}
