import { fileURLToPath } from "node:url"
import { dirname, resolve } from "node:path"
import dotenv from "dotenv"

// Load the repo-root .env (this file lives at apps/api/src/index.ts).
const __dirname = dirname(fileURLToPath(import.meta.url))
dotenv.config({ path: resolve(__dirname, "../../../.env") })

const { app } = await import("./app.js")
const { logger } = await import("./lib/logger.js")
const { warmColumnProbes } = await import("./lib/schema-compat.js")

// 常用欄位探測先合併查完（不等它；失敗就照原本的方式逐項探測）。
warmColumnProbes().catch(() => {})

const port = Number(process.env.PORT ?? 4000)

app.listen(port, () => {
  logger.info({ port }, "@hr/api listening")
})
