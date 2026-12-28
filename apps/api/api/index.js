// Vercel serverless entry for @hr/api.
// The Express app is defined in src/app.ts (compiled to dist/app.js by the
// build step) and exported without calling listen(), so it works as a plain
// (req, res) handler that Vercel invokes per request.
import { warmColumnProbes } from "../dist/lib/schema-compat.js"

export { app as default } from "../dist/app.js"

// 冷啟動先把常用欄位探測合併查完（不等它；失敗就照原本的方式逐項探測）。
warmColumnProbes().catch(() => {})
