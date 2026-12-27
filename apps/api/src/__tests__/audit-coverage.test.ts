import { readFileSync, readdirSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { describe, expect, it } from "vitest"
import { AUDIT_TABLE_LABELS, computeAuditDiff, maskAuditValue } from "../services/audit-labels.js"

/**
 * 稽核涵蓋率防漏（2026-12-27 業主：「系統所有資料的修改，都要有記錄」）。
 *
 * 靜態掃描：packages/db 的 schema（pgTable）＋ sql/*.sql（CREATE TABLE）是
 * 全部資料表；sql/*.sql 裡的 audit trigger 宣告（audit_all／audit_mutations，
 * 含 FOREACH 陣列寫法與 DROP）依檔名順序套用，得到每張表的最終稽核狀態。
 * 每張表必須二選一：
 *   • 掛了 audit trigger（整列進 audit_logs），或
 *   • 在下方 EXEMPT 清單裡、附理由（摘要稽核／憑證不複製／系統狀態／私人資料）。
 * 之後新增資料表忘了掛稽核、也沒寫豁免理由，這支測試就會紅。
 * 另外守：掛 trigger 與寫摘要稽核的表都要有中文名（AUDIT_TABLE_LABELS），
 * 稽核頁篩選器才不會顯示英文表名。
 *
 * 下半部在 pglite 上實跑 sql/0205（套兩次驗冪等）：tenants 異動的稽核列
 * tenant_id＝id 本人（以前是 NULL，稽核頁查不到）、新掛的表真的會寫、
 * 快照表新增不寫／竄改才寫。沒有 pglite 時該組略過。
 */

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..")
const SQL_DIR = join(REPO, "packages/db/sql")
const SCHEMA_DIR = join(REPO, "packages/db/src/schema")

function stripComments(sql: string): string {
  return sql.replace(/--.*$/gm, "")
}

/** 全部資料表：schema pgTable ＋ sql/ CREATE TABLE。 */
function allTables(): Set<string> {
  const tables = new Set<string>()
  for (const f of readdirSync(SCHEMA_DIR).filter((f) => f.endsWith(".ts"))) {
    const txt = readFileSync(join(SCHEMA_DIR, f), "utf8")
    for (const m of txt.matchAll(/pgTable\(\s*"([a-z_0-9]+)"/g)) tables.add(m[1])
  }
  for (const f of readdirSync(SQL_DIR).filter((f) => f.endsWith(".sql"))) {
    const txt = stripComments(readFileSync(join(SQL_DIR, f), "utf8"))
    for (const m of txt.matchAll(/CREATE TABLE (?:IF NOT EXISTS )?(?:public\.)?"?([a-z_0-9]+)"?\s*\(/gi)) {
      tables.add(m[1])
    }
  }
  return tables
}

/** 依 sql/ 檔名順序套用 audit trigger 的 CREATE／DROP，得到最終涵蓋狀態。 */
function auditCoverage(): Map<string, "audit_all" | "audit_mutations"> {
  const covered = new Map<string, "audit_all" | "audit_mutations">()
  const files = readdirSync(SQL_DIR)
    .filter((f) => f.endsWith(".sql"))
    .sort()
  for (const f of files) {
    const txt = stripComments(readFileSync(join(SQL_DIR, f), "utf8"))
    // 事件依在檔案中出現的順序處理（DROP 後重建是冪等寫法，不能只看有沒有）。
    type Event = { at: number; kind: string; tables: string[]; drop: boolean }
    const events: Event[] = []
    for (const m of txt.matchAll(
      /(CREATE|DROP) TRIGGER (?:IF EXISTS )?(audit_all|audit_mutations)\b[^;']*?ON (?:public\.)?"?([a-z_0-9]+)"?/gi,
    )) {
      if (m[3] === "public") continue
      events.push({ at: m.index, kind: m[2], tables: [m[3]], drop: m[1].toUpperCase() === "DROP" })
    }
    // FOREACH t IN ARRAY[...] ... 'CREATE/DROP TRIGGER audit_x ... %I' 寫法：
    // 同一 LOOP 內常先 DROP 再 CREATE（冪等），依出現順序逐一記事件，
    // 範圍只到該 LOOP 的 END LOOP，不跨到下一個 DO 區塊。
    for (const m of txt.matchAll(/ARRAY\s*\[([\s\S]*?)\]/g)) {
      const tables = [...m[1].matchAll(/'([a-z_0-9]+)'/g)].map((x) => x[1])
      if (!tables.length) continue
      const start = m.index + m[0].length
      const endLoop = txt.indexOf("END LOOP", start)
      const ahead = txt.slice(start, endLoop === -1 ? start + 1200 : endLoop)
      for (const tm of ahead.matchAll(/(CREATE|DROP) TRIGGER (?:IF EXISTS )?(audit_all|audit_mutations)/g)) {
        events.push({
          at: start + tm.index,
          kind: tm[2],
          tables,
          drop: tm[1].toUpperCase() === "DROP",
        })
      }
    }
    for (const e of events.sort((a, b) => a.at - b.at)) {
      for (const t of e.tables) {
        if (e.drop) {
          if (covered.get(t) === e.kind) covered.delete(t)
        } else {
          covered.set(t, e.kind as "audit_all" | "audit_mutations")
        }
      }
    }
  }
  return covered
}

/**
 * 不掛整列 audit trigger 的表與理由（sql/0205 檔頭同一份清單）。
 * 新增豁免要在這裡寫理由，並確認替代紀錄（摘要稽核）真的有寫。
 */
const EXEMPT: Record<string, string> = {
  audit_logs: "稽核表自己，append-only（sql/0019）",
  // 利潤敏感：DB 函式／應用層寫不含金額與人名的摘要稽核（HR 看得到稽核頁）
  project_billing_shares: "分潤金額屬利潤，set_billing_bonus_shares_batch 寫摘要稽核",
  project_billing_bonus_dates: "發獎金日／本期獎金屬利潤，同上摘要稽核",
  project_billing_bonus_caps: "獎金上限比例屬利潤，set_billing_bonus_cap 寫摘要稽核",
  bonus_run_billing_items: "每期分潤帶入列屬利潤，replaceRunBillingItems 寫摘要稽核",
  project_application_versions: "申請單版本快照含合約金額，record_application_version 寫摘要稽核",
  // 憑證與待執行 payload：不複製雜湊／body 進稽核，關鍵動作寫摘要稽核
  mcp_tokens: "只存 token 雜湊，授權建立／撤銷寫 mcp_grants 摘要稽核",
  mcp_oauth_codes: "授權碼雜湊，短效一次性",
  mcp_confirmations: "確認碼雜湊，危險操作執行寫 mcp_calls 摘要稽核",
  mcp_grants: "授權／金鑰建立與撤銷由應用層寫摘要稽核；last_used_at 高頻更新不記",
  mcp_oauth_clients: "OAuth 用戶端註冊資料，授權本身寫 mcp_grants 摘要稽核",
  mcp_pending_actions: "body 是待執行 payload 不複製；建立／拒絕／執行寫摘要稽核",
  // 系統狀態、鎖、全域表（無 tenant，稽核頁也查不到）
  rate_limits: "限流計數，系統狀態",
  leave_approval_locks: "簽核鎖，系統狀態",
  special_leave_recalc_locks: "重算鎖，系統狀態",
  law_watch_locks: "法規監看鎖，系統狀態",
  calendar_import_fetch_status: "假日匯入抓取狀態，系統狀態",
  law_watch_sources: "全域法規來源抓取狀態，無 tenant",
  law_watch_runs: "法規監看執行紀錄本身，無 tenant",
  law_watch_changes: "全域法規變動；標為已處理由應用層以處理者租戶寫稽核",
  // 個人與通知
  personal_notes: "員工私人筆記，內容不進 HR 看得到的稽核",
  user_preferences: "個人偏好設定",
  notifications: "系統通知，異動只有標已讀",
  // 衍生／去重資料（sql/0041、0075 原本就刻意跳過）
  knowledge_chunks: "文件向量切片，母表 knowledge_documents 已稽核",
  vehicle_reminder_log: "公務車提醒去重紀錄，高頻且無業務意義（sql/0075）",
}

/** 寫摘要稽核（表名會出現在稽核頁）的表：要有中文名。 */
const SUMMARY_AUDIT_TABLES = [
  "project_billing_shares",
  "project_billing_bonus_dates",
  "project_billing_bonus_caps",
  "bonus_run_billing_items",
  "project_application_versions",
  "law_watch_changes",
  "mcp_calls",
  "mcp_grants",
  "mcp_pending_actions",
]

describe("稽核涵蓋率：每張表都要有紀錄或豁免理由", () => {
  const tables = allTables()
  const covered = auditCoverage()

  it("沒有未掛稽核又沒寫豁免理由的表", () => {
    const missing = [...tables].filter((t) => !covered.has(t) && !(t in EXEMPT)).sort()
    expect(missing).toEqual([])
  })

  it("豁免清單沒有過期項目（表不存在或其實已掛 trigger）", () => {
    const stale = Object.keys(EXEMPT)
      .filter((t) => !tables.has(t) || covered.has(t))
      .sort()
    expect(stale).toEqual([])
  })

  it("掛 trigger 與寫摘要稽核的表都有中文名", () => {
    const noLabel = [...covered.keys(), ...SUMMARY_AUDIT_TABLES]
      .filter((t) => tables.has(t) || SUMMARY_AUDIT_TABLES.includes(t))
      .filter((t) => !AUDIT_TABLE_LABELS[t])
      .sort()
    expect(noLabel).toEqual([])
  })

  it("業務表全量稽核、只有高量只增表是僅異動稽核", () => {
    const mutationsOnly = [...covered.entries()]
      .filter(([, kind]) => kind === "audit_mutations")
      .map(([t]) => t)
      .sort()
    expect(mutationsOnly).toEqual([
      "attendance_days",
      "attendance_sheet_snapshots",
      "punch_records",
      "schedules",
    ])
  })
})

describe("敏感欄位遮罩（稽核頁 diff）", () => {
  it("身分證／銀行帳號只留末 4 碼，薪資不遮", () => {
    const diff = computeAuditDiff(
      "UPDATE",
      { national_id: "A123456789", bank_account: "01234567890123", base_salary: 50000 },
      { national_id: "B298765432", bank_account: "98765432109876", base_salary: 55000 },
    )
    const byField = Object.fromEntries(diff.map((d) => [d.field, d]))
    expect(byField.national_id.before).toBe("••••6789")
    expect(byField.national_id.after).toBe("••••5432")
    expect(byField.bank_account.after).toBe("••••9876")
    expect(byField.base_salary.before).toBe(50000)
    expect(byField.base_salary.after).toBe(55000)
  })

  it("巢狀 jsonb 裡的同名鍵一併遮罩，INSERT 列也遮", () => {
    expect(maskAuditValue("features", { bank_account: "0123456789", name: "甲" })).toEqual({
      bank_account: "••••6789",
      name: "甲",
    })
    const diff = computeAuditDiff("INSERT", null, { name: "王小明", payee_bank_account_number: "111122223333" })
    expect(diff.find((d) => d.field === "payee_bank_account_number")?.after).toBe("••••3333")
  })
})

/* ── sql/0205 在 pglite 上實跑 ─────────────────────────────────────── */

type PG = {
  exec: (sql: string) => Promise<unknown>
  query: <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<{ rows: T[] }>
  close: () => Promise<void>
}

async function loadPglite(): Promise<null | (new () => PG)> {
  try {
    const req = createRequire(join(REPO, "packages/db/package.json"))
    const imp = (spec: string) => import(pathToFileURL(req.resolve(spec)).href)
    const { PGlite } = await imp("@electric-sql/pglite")
    return PGlite as new () => PG
  } catch {
    return null
  }
}

describe("sql/0205 稽核補齊（pglite 實跑）", async () => {
  const PGlite = await loadPglite()
  it.skipIf(!PGlite)("套兩次冪等；tenants 異動查得到；新掛表會寫；快照竄改才寫", async () => {
    const db = new PGlite!()
    try {
      await db.exec(`
        CREATE TABLE public.audit_logs (
          id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
          tenant_id uuid, table_name text NOT NULL, record_id uuid,
          action text NOT NULL, old_row jsonb, new_row jsonb,
          actor_emp_id uuid, db_user text, context text,
          at timestamptz NOT NULL DEFAULT now()
        );
        CREATE TABLE public.tenants (id uuid PRIMARY KEY, name text, features jsonb);
        CREATE TABLE public.line_file_backups (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid, message_id text);
        CREATE TABLE public.attendance_sheet_snapshots (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid, payload jsonb);
        CREATE TABLE public.tenant_calendar_days (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid, day date);
        CREATE TABLE public.onboardings (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid, status text);
      `)
      const sql0205 = readFileSync(join(SQL_DIR, "0205_audit_coverage.sql"), "utf8")
      await db.exec(sql0205)
      await db.exec(sql0205) // 冪等：重跑不炸、trigger 不重複

      const T = "11111111-1111-4111-8111-111111111111"
      await db.query("SELECT set_config('request.headers', $1, false)", [
        JSON.stringify({ "x-actor-emp-id": "bbbbbbbb-0000-4000-8000-000000000001", "x-actor-route": "PUT /api/tenant/settings" }),
      ])
      await db.query("INSERT INTO public.tenants (id, name) VALUES ($1, '測試公司')", [T])
      await db.query("UPDATE public.tenants SET features = '{\"a\":1}' WHERE id = $1", [T])
      await db.query("INSERT INTO public.line_file_backups (tenant_id, message_id) VALUES ($1, 'm1')", [T])
      await db.query("INSERT INTO public.tenant_calendar_days (tenant_id, day) VALUES ($1, '2027-01-01')", [T])
      await db.query("INSERT INTO public.onboardings (tenant_id, status) VALUES ($1, 'pending')", [T])
      const snap = await db.query<{ id: string }>(
        "INSERT INTO public.attendance_sheet_snapshots (tenant_id, payload) VALUES ($1, '{}') RETURNING id",
        [T],
      )
      await db.query("UPDATE public.attendance_sheet_snapshots SET payload = '{\"x\":1}' WHERE id = $1", [
        snap.rows[0].id,
      ])

      const logs = await db.query<{
        table_name: string
        action: string
        tenant_id: string | null
        actor_emp_id: string | null
        context: string | null
      }>("SELECT table_name, action, tenant_id, actor_emp_id, context FROM public.audit_logs ORDER BY at, table_name, action")
      const byTable = (t: string) => logs.rows.filter((r) => r.table_name === t)

      // tenants：tenant_id＝id 本人（稽核頁查得到），操作者與端點都有記
      expect(byTable("tenants").map((r) => r.action)).toEqual(["INSERT", "UPDATE"])
      for (const r of byTable("tenants")) {
        expect(r.tenant_id).toBe(T)
        expect(r.actor_emp_id).toBe("bbbbbbbb-0000-4000-8000-000000000001")
        expect(r.context).toBe("PUT /api/tenant/settings")
      }
      expect(byTable("line_file_backups")).toHaveLength(1)
      expect(byTable("tenant_calendar_days")).toHaveLength(1)
      expect(byTable("onboardings")).toHaveLength(1)
      // 快照：新增不寫（本身就是歷史），竄改才寫
      expect(byTable("attendance_sheet_snapshots").map((r) => r.action)).toEqual(["UPDATE"])
    } finally {
      await db.close()
    }
  })
})
