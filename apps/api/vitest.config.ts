import { fileURLToPath } from "node:url"
import { dirname, resolve } from "node:path"
import { defineConfig } from "vitest/config"

const __dirname = dirname(fileURLToPath(import.meta.url))

export default defineConfig({
  test: {
    // Load the repo-root .env before any test module is imported, then OVERRIDE the
    // Supabase vars: live tests only ever talk to TEST_SUPABASE_URL (local / test DB),
    // never the production project (helpers/test-db-guard.ts).
    setupFiles: [resolve(__dirname, "src/__tests__/setup.ts")],
    // 整輪開跑前檢查 TEST_SUPABASE_URL：指向正式庫就 throw（見 helpers/test-db-guard.ts）。
    globalSetup: [resolve(__dirname, "src/__tests__/global-setup.ts")],
    // `npm run build` compiles src/__tests__ into dist/ too (tsconfig includes
    // src/**); vitest 4 no longer excludes dist by default, so without this a
    // built checkout runs every suite twice (once from .ts, once from .js).
    exclude: ["**/node_modules/**", "**/dist/**"],
    // Live integration tests hit a single test Supabase (npm run test:live). Run test files
    // serially (parallel beforeAll's trip Supabase's auth login-burst limit)
    // and allow generous timeouts for the network round-trips.
    fileParallelism: false,
    testTimeout: 15000,
    hookTimeout: 30000,
  },
})
