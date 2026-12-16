import { fileURLToPath } from "node:url"
import { dirname, resolve } from "node:path"
import dotenv from "dotenv"
import { resolveTestDb } from "./helpers/test-db-guard"

// vitest globalSetup：整輪測試開跑前（任何測試檔 import、任何網路請求之前）檢查一次測試庫目標，
// 指向正式庫就在這裡 throw，整輪直接停；否則印一行說明這輪 live 測試跑不跑、連哪裡。
// 每個測試檔各自的覆寫在 setup.ts（setupFiles）做，這裡只負責 fail-fast 與那一行說明。
export default function globalSetup(): void {
  const __dirname = dirname(fileURLToPath(import.meta.url))
  const fromFile: Record<string, string> = {}
  dotenv.config({ path: resolve(__dirname, "../../../../.env"), processEnv: fromFile })
  const env = { ...fromFile, ...process.env }
  const d = resolveTestDb(env, env.SUPABASE_URL)
  if (d.mode === "skip") console.log(`[test-db-guard] ${d.reason}`)
  else console.log(`[test-db-guard] live 測試連 ${d.local ? "本機" : "測試專用"}庫 ${d.host}`)
}
