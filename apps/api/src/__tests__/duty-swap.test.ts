import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { describe, expect, it } from "vitest"
import {
  canDecide,
  effectiveStatus,
  isSwapTableMissing,
  swapCounts,
  validateCreateSwap,
  type SwapLike,
} from "../services/duty-swap"

/**
 * 值日／總機換班（sql/0206）：建立防呆、誰能決定、待處理筆數的純邏輯，
 * 加上在 pglite 上實跑遷移檔與 duty_swap_accept()（交易換格、搶認領、
 * 同日已有另一班、非指定對象同意被擋）。
 */

const TODAY = "2027-01-04"
const ME = "me"
const OTHER = "other"

function roster(id: string, employee_id: string, work_date = "2027-01-05", duty_type = "duty") {
  return { id, employee_id, work_date, duty_type }
}

function swap(partial: Partial<SwapLike>): SwapLike {
  return {
    id: "s1",
    duty_type: "duty",
    mode: "open_claim",
    roster_id: "r1",
    work_date: "2027-01-05",
    requester_emp_id: OTHER,
    target_roster_id: null,
    target_work_date: null,
    target_emp_id: null,
    status: "pending",
    ...partial,
  }
}

describe("validateCreateSwap — 建立防呆", () => {
  it("只能換自己的、已過日期不可換", () => {
    expect(validateCreateSwap({ meId: ME, today: TODAY, mode: "open_claim", roster: roster("r1", OTHER) })).toBe(
      "not_your_roster",
    )
    expect(
      validateCreateSwap({ meId: ME, today: TODAY, mode: "open_claim", roster: roster("r1", ME, "2027-01-03") }),
    ).toBe("roster_in_past")
    // 今天的班可以換（還沒過）。
    expect(
      validateCreateSwap({ meId: ME, today: TODAY, mode: "open_claim", roster: roster("r1", ME, TODAY) }),
    ).toBeNull()
  })

  it("互換日期：同職務才行、不能選自己或已過的日期", () => {
    const mine = roster("r1", ME)
    expect(validateCreateSwap({ meId: ME, today: TODAY, mode: "swap_date", roster: mine })).toBe("target_required")
    expect(
      validateCreateSwap({ meId: ME, today: TODAY, mode: "swap_date", roster: mine, targetRoster: roster("r2", ME) }),
    ).toBe("target_is_self")
    expect(
      validateCreateSwap({
        meId: ME,
        today: TODAY,
        mode: "swap_date",
        roster: mine,
        targetRoster: roster("r2", OTHER, "2027-01-06", "reception"),
      }),
    ).toBe("target_type_mismatch")
    expect(
      validateCreateSwap({
        meId: ME,
        today: TODAY,
        mode: "swap_date",
        roster: mine,
        targetRoster: roster("r2", OTHER, "2027-01-03"),
      }),
    ).toBe("target_in_past")
    expect(
      validateCreateSwap({
        meId: ME,
        today: TODAY,
        mode: "swap_date",
        roster: mine,
        targetRoster: roster("r2", OTHER, "2027-01-06"),
      }),
    ).toBeNull()
  })

  it("請同事代班：要有對象、不能是自己", () => {
    const mine = roster("r1", ME)
    expect(validateCreateSwap({ meId: ME, today: TODAY, mode: "ask_person", roster: mine })).toBe("target_required")
    expect(validateCreateSwap({ meId: ME, today: TODAY, mode: "ask_person", roster: mine, targetEmpId: ME })).toBe(
      "target_is_self",
    )
    expect(validateCreateSwap({ meId: ME, today: TODAY, mode: "ask_person", roster: mine, targetEmpId: OTHER })).toBeNull()
  })
})

describe("canDecide / effectiveStatus / swapCounts", () => {
  it("同意者：互換＝對方格子主人、代班＝被請的人、開放認領＝任一同事（非本人）", () => {
    expect(canDecide(swap({ mode: "swap_date", target_roster_id: "r2" }), ME, "accept", ME)).toBe(true)
    expect(canDecide(swap({ mode: "swap_date", target_roster_id: "r2" }), ME, "accept", "third")).toBe(false)
    expect(canDecide(swap({ mode: "ask_person", target_emp_id: ME }), ME, "accept")).toBe(true)
    expect(canDecide(swap({ mode: "ask_person", target_emp_id: "third" }), ME, "accept")).toBe(false)
    expect(canDecide(swap({ mode: "open_claim" }), ME, "accept")).toBe(true)
    expect(canDecide(swap({ mode: "open_claim", requester_emp_id: ME }), ME, "accept")).toBe(false)
  })

  it("拒絕只有被指定的人；開放認領無人可拒；取消只有申請人", () => {
    expect(canDecide(swap({ mode: "open_claim" }), ME, "reject")).toBe(false)
    expect(canDecide(swap({ mode: "ask_person", target_emp_id: ME }), ME, "reject")).toBe(true)
    expect(canDecide(swap({ requester_emp_id: ME }), ME, "cancel")).toBe(true)
    expect(canDecide(swap({}), ME, "cancel")).toBe(false)
    expect(canDecide(swap({ status: "accepted", mode: "open_claim" }), ME, "accept")).toBe(false)
  })

  it("pending 但日期已過＝expired；筆數分等我／開放認領／我提出的", () => {
    expect(effectiveStatus(swap({ work_date: "2027-01-03" }), TODAY)).toBe("expired")
    expect(effectiveStatus(swap({}), TODAY)).toBe("pending")
    const swaps = [
      swap({ id: "a", mode: "ask_person", target_emp_id: ME }),
      swap({ id: "b", mode: "open_claim" }),
      swap({ id: "c", mode: "open_claim", requester_emp_id: ME }),
      swap({ id: "d", mode: "open_claim", work_date: "2027-01-03" }), // 已過期不算
      swap({ id: "e", mode: "ask_person", target_emp_id: "third" }),
    ]
    expect(swapCounts(swaps, ME, TODAY)).toEqual({ awaitingMe: 1, openClaims: 1, myPending: 1 })
  })

  it("未套用 sql/0206 的錯誤判讀", () => {
    expect(isSwapTableMissing({ code: "42P01", message: "relation does not exist" })).toBe(true)
    expect(isSwapTableMissing({ code: "PGRST205", message: "Could not find the table" })).toBe(true)
    expect(isSwapTableMissing({ message: 'relation "public.duty_swap_requests" does not exist' })).toBe(true)
    expect(isSwapTableMissing({ code: "23505", message: "duplicate key" })).toBe(false)
    expect(isSwapTableMissing(null)).toBe(false)
  })
})

/* ── sql/0206 在 pglite 上實跑 ─────────────────────────────────────── */

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..")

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

describe("sql/0206 換班表＋duty_swap_accept（pglite 實跑）", async () => {
  const PGlite = await loadPglite()
  it.skipIf(!PGlite)("套兩次冪等；互換／認領換格正確；搶單與同日重複被擋", { timeout: 90_000 }, async () => {
    const db = new PGlite!()
    try {
      await db.exec(`
        CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
        CREATE TABLE public.tenants (id uuid PRIMARY KEY);
        CREATE TABLE public.employees (id uuid PRIMARY KEY, tenant_id uuid, status text NOT NULL DEFAULT 'active');
        CREATE TABLE public.duty_rosters (
          id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL,
          duty_type text NOT NULL, work_date date NOT NULL, employee_id uuid NOT NULL,
          UNIQUE (tenant_id, duty_type, work_date)
        );
        CREATE OR REPLACE FUNCTION public.forbid_hard_delete() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'hard delete forbidden'; END $$;
        CREATE OR REPLACE FUNCTION public.audit_row() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RETURN COALESCE(NEW, OLD); END $$;
        CREATE OR REPLACE FUNCTION public.set_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN NEW.updated_at = now(); RETURN NEW; END $$;
      `)
      const sql0206 = readFileSync(join(REPO, "packages/db/sql/0206_duty_swap_requests.sql"), "utf8")
      await db.exec(sql0206)
      await db.exec(sql0206) // 冪等

      const T = "11111111-1111-4111-8111-111111111111"
      const A = "aaaaaaaa-0000-4000-8000-000000000001"
      const B = "bbbbbbbb-0000-4000-8000-000000000002"
      const C = "cccccccc-0000-4000-8000-000000000003"
      await db.query("INSERT INTO public.tenants VALUES ($1)", [T])
      for (const id of [A, B, C]) await db.query("INSERT INTO public.employees (id, tenant_id) VALUES ($1, $2)", [id, T])
      // A 值日 1/5、B 值日 1/6、C 總機 1/5
      const rA = (await db.query<{ id: string }>(
        "INSERT INTO public.duty_rosters (tenant_id, duty_type, work_date, employee_id) VALUES ($1,'duty','2027-01-05',$2) RETURNING id",
        [T, A],
      )).rows[0].id
      const rB = (await db.query<{ id: string }>(
        "INSERT INTO public.duty_rosters (tenant_id, duty_type, work_date, employee_id) VALUES ($1,'duty','2027-01-06',$2) RETURNING id",
        [T, B],
      )).rows[0].id
      await db.query(
        "INSERT INTO public.duty_rosters (tenant_id, duty_type, work_date, employee_id) VALUES ($1,'reception','2027-01-05',$2)",
        [T, C],
      )

      // A 跟 B 互換日期；C 不是對方，不能同意；B 同意後兩格對調。
      const swap1 = (await db.query<{ id: string }>(
        `INSERT INTO public.duty_swap_requests
           (tenant_id, duty_type, mode, roster_id, work_date, requester_emp_id, target_roster_id, target_work_date)
         VALUES ($1,'duty','swap_date',$2,'2027-01-05',$3,$4,'2027-01-06') RETURNING id`,
        [T, rA, A, rB],
      )).rows[0].id
      // 同一格再開一筆 pending → partial unique 擋下
      await expect(
        db.query(
          `INSERT INTO public.duty_swap_requests
             (tenant_id, duty_type, mode, roster_id, work_date, requester_emp_id)
           VALUES ($1,'duty','open_claim',$2,'2027-01-05',$3)`,
          [T, rA, A],
        ),
      ).rejects.toThrow()
      await expect(
        db.query("SELECT public.duty_swap_accept($1,$2,$3,'2027-01-04')", [T, swap1, C]),
      ).rejects.toThrow(/not_your_turn/)
      await db.query("SELECT public.duty_swap_accept($1,$2,$3,'2027-01-04')", [T, swap1, B])
      const after = await db.query<{ work_date: string; employee_id: string }>(
        "SELECT work_date::text, employee_id FROM public.duty_rosters WHERE duty_type='duty' ORDER BY work_date",
      )
      expect(after.rows).toEqual([
        { work_date: "2027-01-05", employee_id: B },
        { work_date: "2027-01-06", employee_id: A },
      ])
      // 已成立的再同意一次 → swap_not_pending
      await expect(
        db.query("SELECT public.duty_swap_accept($1,$2,$3,'2027-01-04')", [T, swap1, B]),
      ).rejects.toThrow(/swap_not_pending/)

      // B（現值 1/5）開放認領；C 那天已有總機 → already_on_duty_that_day；A 認領成功。
      const swap2 = (await db.query<{ id: string }>(
        `INSERT INTO public.duty_swap_requests
           (tenant_id, duty_type, mode, roster_id, work_date, requester_emp_id)
         VALUES ($1,'duty','open_claim',$2,'2027-01-05',$3) RETURNING id`,
        [T, rA, B],
      )).rows[0].id
      await expect(
        db.query("SELECT public.duty_swap_accept($1,$2,$3,'2027-01-04')", [T, swap2, C]),
      ).rejects.toThrow(/already_on_duty_that_day/)
      await db.query("SELECT public.duty_swap_accept($1,$2,$3,'2027-01-04')", [T, swap2, A])
      const owner = await db.query<{ employee_id: string }>(
        "SELECT employee_id FROM public.duty_rosters WHERE id = $1",
        [rA],
      )
      expect(owner.rows[0].employee_id).toBe(A)
    } finally {
      await db.close()
    }
  })
})
