import { readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import postgres from "postgres"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"

/**
 * 真的在 PostgreSQL 上跑 migration 0103＋0104＋0105＋0127 的 decide_vendor_bank_change（API 測試裡它是 mock）。
 * 需要一個可以隨意建表的空資料庫：VBC_PG_URL=postgres://postgres@localhost:55433/xxx（本機臨時 cluster）。
 * 沒設就整組略過（CI 不連 DB）。全部是假資料；每個測試前重建 schema。
 */
const URL = process.env.VBC_PG_URL
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const M0103 = readFileSync(resolve(root, "migrations/0103_vendor_bank_change_review.sql"), "utf8")
const M0104 = readFileSync(resolve(root, "migrations/0104_vendor_bank_verified.sql"), "utf8")
const M0105 = readFileSync(resolve(root, "migrations/0105_vendor_bank_reviewer_boss_only.sql"), "utf8")
const M0127 = readFileSync(resolve(root, "migrations/0127_vendor_bank_accounts.sql"), "utf8")

const T = "11111111-1111-4111-8111-111111111111"
const V = "a0000000-0000-4000-8000-000000000001"
const V2 = "a0000000-0000-4000-8000-000000000002"
const E1 = "e0000000-0000-4000-8000-000000000001"
const E2 = "e0000000-0000-4000-8000-000000000002" // platform_admin（覆核者）
const E3 = "e0000000-0000-4000-8000-000000000003" // hr_admin（不能覆核）
const E4 = "e0000000-0000-4000-8000-000000000004" // 設定的老闆（role employee）
const E5 = "e0000000-0000-4000-8000-000000000005" // 離職的 platform_admin
const R = "b0000000-0000-4000-8000-000000000001"

const BASE = `
DROP SCHEMA public CASCADE; CREATE SCHEMA public;
DO $$ BEGIN CREATE ROLE anon; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE ROLE authenticated; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE ROLE service_role; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
CREATE TABLE public.tenants(id uuid PRIMARY KEY, features jsonb);
CREATE TABLE public.employees(id uuid PRIMARY KEY, tenant_id uuid, role text, status text);
CREATE TABLE public.vendors(id uuid PRIMARY KEY, tenant_id uuid, name text, bank_code text, bank_name text, bank_account text, account_holder text, deleted_at timestamptz, updated_at timestamptz);
CREATE TABLE public.disbursements(id uuid PRIMARY KEY, tenant_id uuid, vendor_id uuid, status text);
CREATE TABLE public.audit_logs(id bigserial PRIMARY KEY, tenant_id uuid, table_name text, record_id uuid, action text, old_row jsonb, new_row jsonb, db_user text, actor_emp_id uuid, context text);
INSERT INTO public.tenants VALUES ('${T}', '{"approval": {"fallbackApproverEmpId": "${E4.toUpperCase()}"}}');
INSERT INTO public.employees VALUES ('${E1}', '${T}', 'accountant', 'active'), ('${E2}', '${T}', 'platform_admin', 'active'),
  ('${E3}', '${T}', 'hr_admin', 'active'), ('${E4}', '${T}', 'employee', 'active'), ('${E5}', '${T}', 'platform_admin', 'terminated');
INSERT INTO public.vendors VALUES ('${V}', '${T}', '測試甲', '000', '測試銀行', '0000000000001', '測試甲', NULL, now());
INSERT INTO public.vendors VALUES ('${V2}', '${T}', '測試乙', NULL, NULL, NULL, NULL, NULL, now());
`

describe.skipIf(!URL)("decide_vendor_bank_change（真 PostgreSQL）", () => {
  const sql = postgres(URL ?? "postgres://invalid", { max: 1, onnotice: () => {} })
  const decide = (actor: string, action: string, note: string | null = null, id = R) =>
    sql`select public.decide_vendor_bank_change(${T}::uuid, ${id}::uuid, ${actor}::uuid, ${action}, ${note}) as out`.then((r) => r[0]!.out as Record<string, unknown>)
  const errOf = (p: Promise<unknown>) => p.then(() => "ok", (e: Error) => e.message)
  const vendor = (id = V) => sql`select * from public.vendors where id = ${id}`.then((r) => r[0]!)
  const request = () => sql`select * from public.vendor_bank_change_requests where id = ${R}`.then((r) => r[0]!)

  beforeAll(async () => {
    await sql`select 1`
  })
  afterAll(async () => {
    await sql.end()
  })
  beforeEach(async () => {
    await sql.unsafe(BASE)
    await sql.unsafe(M0103)
    await sql.unsafe(M0104)
    await sql.unsafe(M0104) // 可重跑
    await sql.unsafe(M0105)
    await sql.unsafe(M0105)
    await sql.unsafe(M0127)
    await sql.unsafe(M0127)
    await sql`insert into public.vendor_bank_change_requests
      (id, tenant_id, vendor_id, requested_by_emp_id, old_bank_code, old_bank_name, old_bank_account, old_account_holder,
       new_bank_code, new_bank_name, new_bank_account, new_account_holder, reason)
      values (${R}, ${T}, ${V}, ${E1}, '000', '測試銀行', '0000000000001', '測試甲', '000', '測試銀行', '0000000000002', '測試甲', '測試原因')`
  })

  it("回填：既有有帳號的廠商標已確認、沒帳號的不標；重跑 0104 不會把之後新建的未確認帳號標成已確認", async () => {
    expect((await vendor()).bank_verified_at).not.toBeNull()
    expect((await vendor()).bank_verified_by).toBeNull()
    expect((await vendor(V2)).bank_verified_at).toBeNull()
    await sql`update public.vendors set bank_account = '0000000000009' where id = ${V2}`
    await sql.unsafe(M0104)
    expect((await vendor(V2)).bank_verified_at).toBeNull()
  })

  it("S1：HR、離職的 platform_admin、會計不能核准／退回；設定老闆（非後台角色）可以", async () => {
    for (const who of [E3, E5, E1]) {
      expect(await errOf(decide(who, "approve"))).toContain("not_bank_change_reviewer")
      expect(await errOf(decide(who, "reject", "x"))).toContain("not_bank_change_reviewer")
    }
    expect((await vendor()).bank_account).toBe("0000000000001")
    expect((await decide(E4, "approve")).status).toBe("approved")
  })

  it("取消不限覆核者（API 判斷申請人／HR）", async () => {
    expect((await decide(E3, "cancel")).status).toBe("cancelled")
  })

  it("申請人本人（platform_admin）核准 → self_review；名冊不變", async () => {
    await sql`update public.vendor_bank_change_requests set requested_by_emp_id = ${E2} where id = ${R}`
    expect(await errOf(decide(E2, "approve"))).toContain("vendor_bank_change_self_review")
    expect((await vendor()).bank_account).toBe("0000000000001")
  })

  it("舊值樂觀檢查：申請後名冊被改過 → stale、不套用、仍 pending", async () => {
    await sql`update public.vendors set bank_account = '0000000000077' where id = ${V}`
    expect(await errOf(decide(E2, "approve"))).toContain("vendor_bank_change_stale")
    expect((await vendor()).bank_account).toBe("0000000000077")
    expect((await request()).status).toBe("pending")
  })

  it("送簽中／已核准的放款單擋核准；草稿不擋", async () => {
    await sql`insert into public.disbursements values (gen_random_uuid(), ${T}, ${V}, 'pending_approval')`
    expect(await errOf(decide(E2, "approve"))).toContain("vendor_has_open_disbursements")
    await sql`update public.disbursements set status = 'draft'`
    expect((await decide(E2, "approve")).status).toBe("approved")
  })

  it("核准：寫入名冊＋bank_verified_at／by＋bank_changed_at、狀態 approved、寫稽核；不能再處理", async () => {
    expect((await decide(E2, "approve", "測試核對過")).status).toBe("approved")
    const v = await vendor()
    expect(v.bank_account).toBe("0000000000002")
    expect(v.bank_verified_by).toBe(E2)
    expect(v.bank_verified_at).not.toBeNull()
    expect(v.bank_changed_at).not.toBeNull()
    expect(await request()).toMatchObject({ status: "approved", decided_by_emp_id: E2, decision_note: "測試核對過" })
    const audits = await sql`select new_row from public.audit_logs where table_name = 'vendor_bank_change_requests'`
    expect(audits.some((a) => (a.new_row as Record<string, unknown>).status === "approved")).toBe(true)
    expect(await errOf(decide(E2, "reject", "x"))).toContain("vendor_bank_change_not_pending")
  })

  it("退回：名冊不變、狀態 rejected；同廠商第二筆 pending 被唯一索引擋", async () => {
    await expect(
      sql`insert into public.vendor_bank_change_requests (tenant_id, vendor_id, requested_by_emp_id) values (${T}, ${V}, ${E2})`,
    ).rejects.toThrow(/vendor_bank_change_requests_one_pending_uq/)
    expect((await decide(E2, "reject", "不符")).status).toBe("rejected")
    expect((await vendor()).bank_account).toBe("0000000000001")
    await sql`insert into public.vendor_bank_change_requests (tenant_id, vendor_id, requested_by_emp_id) values (${T}, ${V}, ${E2})`
  })

  it("權限：anon／authenticated 不能讀表或執行函式", async () => {
    const [p] = await sql`select has_table_privilege('anon', 'public.vendor_bank_change_requests', 'select') as a,
      has_function_privilege('authenticated', 'public.decide_vendor_bank_change(uuid,uuid,uuid,text,text)', 'execute') as b,
      has_function_privilege('service_role', 'public.decide_vendor_bank_change(uuid,uuid,uuid,text,text)', 'execute') as c`
    expect(p).toMatchObject({ a: false, b: false, c: true })
  })

  describe("0127 額外帳號", () => {
    const A = "c0000000-0000-4000-8000-000000000001"
    const R2 = "b0000000-0000-4000-8000-000000000002"
    const account = () => sql`select * from public.vendor_bank_accounts where id = ${A}`.then((r) => r[0]!)
    beforeEach(async () => {
      await sql`delete from public.vendor_bank_change_requests`
      await sql`insert into public.vendor_bank_accounts (id, tenant_id, vendor_id, label) values (${A}, ${T}, ${V}, '備用')`
      await sql`insert into public.vendor_bank_change_requests
        (id, tenant_id, vendor_id, vendor_bank_account_id, requested_by_emp_id, new_bank_code, new_bank_name, new_bank_account, new_account_holder)
        values (${R2}, ${T}, ${V}, ${A}, ${E1}, '001', '測試二銀', '0000000000055', '測試甲')`
    })

    it("核准只寫額外帳號並標已確認，主要帳戶不動", async () => {
      const before = await vendor()
      expect((await decide(E4, "approve", null, R2)).status).toBe("approved")
      expect(await account()).toMatchObject({ bank_account: "0000000000055", bank_code: "001", account_holder: "測試甲", bank_verified_by: E4 })
      expect((await account()).bank_verified_at).not.toBeNull()
      expect(await vendor()).toEqual(before)
    })

    it("覆核者與不得自核的檢查照舊", async () => {
      expect(await errOf(decide(E3, "approve", null, R2))).toContain("not_bank_change_reviewer")
      await sql`update public.vendor_bank_change_requests set requested_by_emp_id = ${E2} where id = ${R2}`
      expect(await errOf(decide(E2, "approve", null, R2))).toContain("vendor_bank_change_self_review")
      expect((await account()).bank_verified_at).toBeNull()
    })

    it("退回從未確認過的帳號 → 停用；已停用的帳號不能核准", async () => {
      await sql`update public.vendor_bank_accounts set disabled_at = now() where id = ${A}`
      expect(await errOf(decide(E2, "approve", null, R2))).toContain("vendor_bank_account_not_found")
      await sql`update public.vendor_bank_accounts set disabled_at = null where id = ${A}`
      expect((await decide(E2, "reject", "不符", R2)).status).toBe("rejected")
      expect((await account()).disabled_at).not.toBeNull()
    })

    it("只有指定該帳號的在途放款單會擋；舊值不符 → stale；別家廠商的帳號不套用", async () => {
      await sql`insert into public.disbursements values (gen_random_uuid(), ${T}, ${V}, 'approved', ${A})`
      expect(await errOf(decide(E2, "approve", null, R2))).toContain("vendor_has_open_disbursements")
      await sql`update public.disbursements set vendor_bank_account_id = null`
      await sql`update public.vendor_bank_accounts set bank_account = '0000000000088' where id = ${A}`
      expect(await errOf(decide(E2, "approve", null, R2))).toContain("vendor_bank_change_stale")
      await sql`update public.vendor_bank_accounts set bank_account = null, vendor_id = ${V2} where id = ${A}`
      expect(await errOf(decide(E2, "approve", null, R2))).toContain("vendor_bank_account_not_found")
    })

    it("未確認或停用的帳號不能設為預設；RLS 開且沒有 policy、anon／authenticated 無權限", async () => {
      await expect(sql`update public.vendor_bank_accounts set is_default = true where id = ${A}`).rejects.toThrow(/default_chk/)
      const [p] = await sql`select relrowsecurity as rls, (select count(*)::int from pg_policies where tablename = 'vendor_bank_accounts') as policies,
        has_table_privilege('anon', 'public.vendor_bank_accounts', 'select') as a, has_table_privilege('authenticated', 'public.vendor_bank_accounts', 'insert') as b
        from pg_class where oid = 'public.vendor_bank_accounts'::regclass`
      expect(p).toMatchObject({ rls: true, policies: 0, a: false, b: false })
    })
  })
})
