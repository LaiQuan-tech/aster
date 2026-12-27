import { Router, type Request, type Response, type NextFunction } from "express"
import { z } from "zod"
import { requireAuth } from "../middleware/auth.js"
import { requireTenant } from "../middleware/tenant.js"
import { requireCapability } from "../middleware/capability.js"
import { resolveSelf } from "../middleware/scope.js"
import { supabaseAdmin } from "../lib/supabase.js"
import { getTenantTimezone } from "../lib/tenant-tz.js"
import { addDaysKey, todayKey } from "../lib/tz.js"
import { writeAuditLog } from "../services/audit.js"
import { enqueue } from "../services/notify.js"
import { loadApprovedAbsences } from "../services/absence-cover.js"
import {
  DUTY_LABEL,
  canDecide,
  effectiveStatus,
  isSwapTableMissing,
  swapCounts,
  validateCreateSwap,
  type DutyType,
  type SwapLike,
} from "../services/duty-swap.js"

/**
 * 值日生／總機換班（sql/0206 duty_swap_requests）——員工手機端自己換班。
 *
 *   GET  /duty-swaps/overview   任何員工：我的值日、未來排班表、同事名單、
 *                               待處理換班（等我／開放認領／我提出的）與筆數
 *   POST /duty-swaps            提出換班（互換日期／請同事代班／開放認領）
 *   POST /duty-swaps/:id/accept 同意／認領（DB 函式 duty_swap_accept 交易換格）
 *   POST /duty-swaps/:id/reject 拒絕（被指定的對象）
 *   POST /duty-swaps/:id/cancel 取消（申請人本人）
 *   GET  /duty-swaps/admin      HR：換班紀錄（後台排班頁紀錄區）
 *
 * 防呆：只能換自己的、已過日期不可換、值日／總機不跨職務互換、不能換到
 * 自己已核准請假（／在家／出差）的日子、接班的人那天不能已有另一班、
 * 同一格同時一筆待處理。通知走既有 enqueue（站內＋依設定 Email／LINE）。
 * sql/0206 未套用時回 ready:false／503 duty_swap_not_ready，不崩。
 */
export const dutySwapsRouter = Router()

const SWAP_COLS =
  "id, duty_type, mode, roster_id, work_date, requester_emp_id, target_roster_id, target_work_date, target_emp_id, note, status, accepted_by_emp_id, decided_at, created_at"

interface SwapRow extends SwapLike {
  note: string | null
  accepted_by_emp_id: string | null
  decided_at: string | null
  created_at: string
}

interface RosterRow {
  id: string
  duty_type: string
  work_date: string
  employee_id: string
}

const createSchema = z.object({
  rosterId: z.string().uuid(),
  mode: z.enum(["swap_date", "ask_person", "open_claim"]),
  targetRosterId: z.string().uuid().optional(),
  targetEmpId: z.string().uuid().optional(),
  note: z.string().trim().max(200).optional(),
})

const ERROR_MESSAGES: Record<string, string> = {
  not_your_roster: "只能換自己被排到的那一天",
  roster_in_past: "已經過了的日期不能換班",
  target_required: "請選擇要換的日期或同事",
  target_is_self: "不能跟自己換班",
  target_type_mismatch: "值日只能換值日、總機只能換總機，不能跨職務互換",
  target_in_past: "對方的日期已經過了，不能換",
  target_same_roster: "不能選同一天",
  already_pending: "這一天已經有一筆待處理的換班申請，先取消或等對方回覆",
  taker_on_leave: "對方那天已請假（或在家／出差），不能接這班",
  requester_on_leave: "你那天已請假（或在家／出差），不能換到那一天",
  actor_on_leave: "你那天已請假（或在家／出差），不能接這班",
  already_on_duty_that_day: "那天已經有另一班（值日或總機），不能再接",
  swap_not_found: "找不到這筆換班申請",
  swap_not_pending: "這筆換班已經處理過了",
  swap_expired: "這筆換班的日期已經過了",
  not_your_turn: "這筆換班不是由你決定",
  roster_changed: "排班已經被改過，這筆申請失效，請重新提出",
  actor_inactive: "你的員工狀態不是在職，不能接班",
  duty_swap_not_ready: "換班功能待套用資料庫更新（sql/0206），請洽管理員",
}

function fail(res: Response, status: number, code: string): void {
  res.status(status).json({ error: code, message: ERROR_MESSAGES[code] ?? code })
}

async function namesOf(tenantId: string, ids: Array<string | null | undefined>): Promise<Map<string, string>> {
  const unique = Array.from(new Set(ids.filter((id): id is string => !!id)))
  if (unique.length === 0) return new Map()
  const { data, error } = await supabaseAdmin
    .from("employees")
    .select("id, name")
    .eq("tenant_id", tenantId)
    .in("id", unique)
  if (error) throw new Error(`duty-swaps (names): ${error.message}`)
  return new Map((data ?? []).map((r) => [r.id as string, (r.name as string) ?? ""]))
}

async function hrAdminIds(tenantId: string): Promise<string[]> {
  const { data, error } = await supabaseAdmin
    .from("employees")
    .select("id")
    .eq("tenant_id", tenantId)
    .eq("status", "active")
    .in("role", ["hr_admin", "platform_admin"])
  if (error) {
    console.warn(`[duty-swaps] hr admins unavailable: ${error.message}`)
    return []
  }
  return (data ?? []).map((r) => r.id as string)
}

/** 這個人這天有已核准請假／在家／出差（整天或半天都算，避免換到請假日）。 */
async function onLeaveThatDay(tenantId: string, empId: string, date: string, tz: string): Promise<boolean> {
  const rows = await loadApprovedAbsences(tenantId, [empId], date, date, tz)
  return rows.length > 0
}

/** 這個人這天已有值日／總機任一班（exceptRosterId＝互換時要讓出的那格不算）。 */
async function hasDutyThatDay(
  tenantId: string,
  empId: string,
  date: string,
  exceptRosterId?: string,
): Promise<boolean> {
  let query = supabaseAdmin
    .from("duty_rosters")
    .select("id")
    .eq("tenant_id", tenantId)
    .eq("employee_id", empId)
    .eq("work_date", date)
  if (exceptRosterId) query = query.neq("id", exceptRosterId)
  const { data, error } = await query.limit(1)
  if (error) throw new Error(`duty-swaps (hasDutyThatDay): ${error.message}`)
  return (data ?? []).length > 0
}

async function loadSwap(tenantId: string, id: string): Promise<SwapRow | null> {
  const { data, error } = await supabaseAdmin
    .from("duty_swap_requests")
    .select(SWAP_COLS)
    .eq("tenant_id", tenantId)
    .eq("id", id)
    .maybeSingle()
  if (error) throw Object.assign(new Error(error.message), { code: error.code })
  return (data as SwapRow | null) ?? null
}

/** target_roster 目前的主人（swap_date 的決定者以現況為準）。 */
async function targetOwnerOf(tenantId: string, swap: SwapLike): Promise<string | null> {
  if (!swap.target_roster_id) return null
  const { data, error } = await supabaseAdmin
    .from("duty_rosters")
    .select("employee_id")
    .eq("tenant_id", tenantId)
    .eq("id", swap.target_roster_id)
    .maybeSingle()
  if (error) throw new Error(`duty-swaps (targetOwner): ${error.message}`)
  return (data?.employee_id as string | undefined) ?? null
}

function describe(swap: Pick<SwapRow, "duty_type" | "mode" | "work_date" | "target_work_date">): string {
  const label = DUTY_LABEL[swap.duty_type as DutyType] ?? swap.duty_type
  if (swap.mode === "swap_date") return `${swap.work_date} ${label} ↔ ${swap.target_work_date ?? ""} ${label}`
  return `${swap.work_date} ${label}`
}

async function enrichSwaps(tenantId: string, swaps: SwapRow[], today: string) {
  const names = await namesOf(
    tenantId,
    swaps.flatMap((s) => [s.requester_emp_id, s.target_emp_id, s.accepted_by_emp_id]),
  )
  // swap_date 的對方是 target_roster 現任主人（申請列只存格子，不存人）。
  const targetRosterIds = swaps.map((s) => s.target_roster_id).filter((id): id is string => !!id)
  const ownerByRoster = new Map<string, string>()
  if (targetRosterIds.length > 0) {
    const { data, error } = await supabaseAdmin
      .from("duty_rosters")
      .select("id, employee_id")
      .eq("tenant_id", tenantId)
      .in("id", targetRosterIds)
    if (error) throw new Error(`duty-swaps (target owners): ${error.message}`)
    for (const r of data ?? []) ownerByRoster.set(r.id as string, r.employee_id as string)
    const ownerNames = await namesOf(tenantId, Array.from(ownerByRoster.values()))
    for (const [id, name] of ownerNames) names.set(id, name)
  }
  return swaps.map((s) => {
    const targetOwnerId = s.target_roster_id ? (ownerByRoster.get(s.target_roster_id) ?? null) : null
    const counterpartId = s.mode === "swap_date" ? targetOwnerId : s.target_emp_id
    return {
      ...s,
      effective_status: effectiveStatus(s, today),
      requesterName: names.get(s.requester_emp_id) ?? null,
      counterpartId,
      counterpartName: counterpartId ? (names.get(counterpartId) ?? null) : null,
      acceptedByName: s.accepted_by_emp_id ? (names.get(s.accepted_by_emp_id) ?? null) : null,
    }
  })
}

/** GET /duty-swaps/overview — ESS 換班頁＋首頁筆數一次拿齊。 */
dutySwapsRouter.get(
  "/duty-swaps/overview",
  requireAuth,
  requireTenant,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    try {
      const me = await resolveSelf(tenantId, req.auth?.userId ?? "")
      if (!me) {
        res.status(403).json({ error: "forbidden" })
        return
      }
      const tz = await getTenantTimezone(tenantId)
      const today = todayKey(tz)
      const horizon = addDaysKey(today, 62)

      const [{ data: rosterData, error: rosterErr }, { data: empData, error: empErr }] = await Promise.all([
        supabaseAdmin
          .from("duty_rosters")
          .select("id, duty_type, work_date, employee_id")
          .eq("tenant_id", tenantId)
          .gte("work_date", today)
          .lte("work_date", horizon)
          .order("work_date", { ascending: true }),
        supabaseAdmin
          .from("employees")
          .select("id, name")
          .eq("tenant_id", tenantId)
          .eq("status", "active")
          .order("name", { ascending: true })
          .limit(500),
      ])
      if (rosterErr) {
        // 排班表本身還沒建（0050 未套）就整包降級，首頁不崩。
        console.warn(`[duty-swaps] rosters unavailable: ${rosterErr.message}`)
        res.status(200).json({ ready: false, meId: me.id, today, mine: [], board: [], colleagues: [], swaps: [], counts: { awaitingMe: 0, openClaims: 0, myPending: 0 } })
        return
      }
      if (empErr) throw new Error(`GET /duty-swaps/overview (employees): ${empErr.message}`)

      const rosters = (rosterData ?? []) as RosterRow[]
      const colleagues = (empData ?? []).map((e) => ({ id: e.id as string, name: (e.name as string) ?? "" }))
      const nameById = new Map(colleagues.map((c) => [c.id, c.name]))
      const board = rosters.map((r) => ({ ...r, employeeName: nameById.get(r.employee_id) ?? null }))
      const mine = board.filter((r) => r.employee_id === me.id)

      // 待處理（全公司，含開放認領）＋我最近 30 天的申請（含已結案，看得到結果）。
      const since = new Date(Date.now() - 30 * 24 * 3600 * 1000).toISOString()
      const [pendingRes, myRes] = await Promise.all([
        supabaseAdmin
          .from("duty_swap_requests")
          .select(SWAP_COLS)
          .eq("tenant_id", tenantId)
          .eq("status", "pending")
          .gte("work_date", today)
          .order("work_date", { ascending: true }),
        supabaseAdmin
          .from("duty_swap_requests")
          .select(SWAP_COLS)
          .eq("tenant_id", tenantId)
          .eq("requester_emp_id", me.id)
          .gte("created_at", since)
          .order("created_at", { ascending: false })
          .limit(50),
      ])
      const swapErr = pendingRes.error ?? myRes.error
      if (swapErr) {
        if (isSwapTableMissing(swapErr)) {
          res.status(200).json({
            ready: false,
            meId: me.id,
            today,
            mine,
            board,
            colleagues: colleagues.filter((c) => c.id !== me.id),
            swaps: [],
            counts: { awaitingMe: 0, openClaims: 0, myPending: 0 },
            message: ERROR_MESSAGES.duty_swap_not_ready,
          })
          return
        }
        throw new Error(`GET /duty-swaps/overview (swaps): ${swapErr.message}`)
      }

      const byId = new Map<string, SwapRow>()
      for (const row of [...(pendingRes.data ?? []), ...(myRes.data ?? [])] as SwapRow[]) byId.set(row.id, row)
      const swaps = await enrichSwaps(tenantId, Array.from(byId.values()), today)
      const ownerBySwap = new Map(
        swaps.filter((s) => s.counterpartId).map((s) => [s.id, s.counterpartId as string]),
      )
      res.status(200).json({
        ready: true,
        meId: me.id,
        today,
        mine,
        board,
        colleagues: colleagues.filter((c) => c.id !== me.id),
        swaps,
        counts: swapCounts(swaps, me.id, today, ownerBySwap),
      })
    } catch (err) {
      next(err)
    }
  },
)

/** POST /duty-swaps — 提出換班。 */
dutySwapsRouter.post(
  "/duty-swaps",
  requireAuth,
  requireTenant,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const parsed = createSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
      return
    }
    try {
      const me = await resolveSelf(tenantId, req.auth?.userId ?? "")
      if (!me || !me.active) {
        res.status(403).json({ error: "forbidden" })
        return
      }
      const tz = await getTenantTimezone(tenantId)
      const today = todayKey(tz)
      const { rosterId, mode, targetRosterId, targetEmpId, note } = parsed.data

      const { data: rosterData, error: rosterErr } = await supabaseAdmin
        .from("duty_rosters")
        .select("id, duty_type, work_date, employee_id")
        .eq("tenant_id", tenantId)
        .eq("id", rosterId)
        .maybeSingle()
      if (rosterErr) throw new Error(`POST /duty-swaps (roster): ${rosterErr.message}`)
      if (!rosterData) {
        fail(res, 404, "swap_not_found")
        return
      }
      const roster = rosterData as RosterRow

      let targetRoster: RosterRow | null = null
      if (mode === "swap_date" && targetRosterId) {
        const { data, error } = await supabaseAdmin
          .from("duty_rosters")
          .select("id, duty_type, work_date, employee_id")
          .eq("tenant_id", tenantId)
          .eq("id", targetRosterId)
          .maybeSingle()
        if (error) throw new Error(`POST /duty-swaps (target roster): ${error.message}`)
        targetRoster = (data as RosterRow | null) ?? null
      }

      const invalid = validateCreateSwap({ meId: me.id, today, mode, roster, targetRoster, targetEmpId })
      if (invalid) {
        fail(res, 400, invalid)
        return
      }

      // 對象必須在職；請假／同日已有班在提出時就先擋（同意時再驗一次）。
      let counterpartId: string | null = null
      if (mode === "ask_person") counterpartId = targetEmpId ?? null
      if (mode === "swap_date") counterpartId = targetRoster?.employee_id ?? null
      if (counterpartId) {
        const { data: emp, error: empErr } = await supabaseAdmin
          .from("employees")
          .select("id")
          .eq("tenant_id", tenantId)
          .eq("id", counterpartId)
          .eq("status", "active")
          .maybeSingle()
        if (empErr) throw new Error(`POST /duty-swaps (counterpart): ${empErr.message}`)
        if (!emp) {
          fail(res, 400, "actor_inactive")
          return
        }
        if (await onLeaveThatDay(tenantId, counterpartId, roster.work_date, tz)) {
          fail(res, 409, "taker_on_leave")
          return
        }
        if (await hasDutyThatDay(tenantId, counterpartId, roster.work_date, targetRoster?.id)) {
          fail(res, 409, "already_on_duty_that_day")
          return
        }
      }
      if (mode === "swap_date" && targetRoster) {
        if (await onLeaveThatDay(tenantId, me.id, targetRoster.work_date, tz)) {
          fail(res, 409, "requester_on_leave")
          return
        }
        if (await hasDutyThatDay(tenantId, me.id, targetRoster.work_date, roster.id)) {
          fail(res, 409, "already_on_duty_that_day")
          return
        }
      }

      const { data: inserted, error: insErr } = await supabaseAdmin
        .from("duty_swap_requests")
        .insert({
          tenant_id: tenantId,
          duty_type: roster.duty_type,
          mode,
          roster_id: roster.id,
          work_date: roster.work_date,
          requester_emp_id: me.id,
          target_roster_id: mode === "swap_date" ? (targetRoster?.id ?? null) : null,
          target_work_date: mode === "swap_date" ? (targetRoster?.work_date ?? null) : null,
          target_emp_id: mode === "ask_person" ? (targetEmpId ?? null) : null,
          note: note || null,
        })
        .select(SWAP_COLS)
        .single()
      if (insErr) {
        if (isSwapTableMissing(insErr)) return fail(res, 503, "duty_swap_not_ready")
        if (insErr.code === "23505") return fail(res, 409, "already_pending")
        throw new Error(`POST /duty-swaps (insert): ${insErr.message}`)
      }
      const swap = inserted as SwapRow

      await writeAuditLog({
        tenantId,
        tableName: "duty_swap_requests",
        recordId: swap.id,
        action: "INSERT",
        newRow: { mode, dutyType: roster.duty_type, workDate: roster.work_date, targetWorkDate: swap.target_work_date },
        actorEmpId: me.id,
        context: "POST /duty-swaps — 提出換班",
      })

      const names = await namesOf(tenantId, [me.id])
      const myName = names.get(me.id) ?? "同事"
      if (counterpartId) {
        await enqueue({
          tenantId,
          employeeIds: [counterpartId],
          type: "duty_swap",
          title: `${myName} 想跟你換班（${describe(swap)}）`,
          body: `${note ? `留言：${note}\n` : ""}到「值日換班」頁同意或拒絕；同意後排班會自動更新。`,
          payload: { swapId: swap.id, event: "requested", recipientRole: "employee" },
        })
      } else {
        // 開放認領不群發全公司（避免 Email／LINE 洗版）：通知管理員，
        // 同事在 ESS 首頁看得到「開放認領 N 筆」並到換班頁認領。
        await enqueue({
          tenantId,
          employeeIds: (await hrAdminIds(tenantId)).filter((id) => id !== me.id),
          type: "duty_swap",
          title: `${myName} 開放認領換班（${describe(swap)}）`,
          body: "員工可在手機端「值日換班」頁認領；有人認領後排班自動更新並通知你。",
          payload: { swapId: swap.id, event: "open_claim", recipientRole: "hr" },
        })
      }

      res.status(201).json({ swap })
    } catch (err) {
      next(err)
    }
  },
)

/** POST /duty-swaps/:id/accept — 同意／認領，交易換格。 */
dutySwapsRouter.post(
  "/duty-swaps/:id/accept",
  requireAuth,
  requireTenant,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const id = req.params.id as string
    try {
      const me = await resolveSelf(tenantId, req.auth?.userId ?? "")
      if (!me || !me.active) {
        res.status(403).json({ error: "forbidden" })
        return
      }
      const swap = await loadSwap(tenantId, id).catch((err: { code?: string; message?: string }) => {
        if (isSwapTableMissing(err)) return "missing" as const
        throw err
      })
      if (swap === "missing") return fail(res, 503, "duty_swap_not_ready")
      if (!swap) return fail(res, 404, "swap_not_found")

      const tz = await getTenantTimezone(tenantId)
      const today = todayKey(tz)
      if (effectiveStatus(swap, today) === "expired") return fail(res, 409, "swap_expired")
      const ownerId = await targetOwnerOf(tenantId, swap)
      if (!canDecide(swap, me.id, "accept", ownerId)) return fail(res, 403, "not_your_turn")

      // 請假在同意當下再驗（申請後才請的假也要擋）；RPC 守歸屬／同日重複。
      if (await onLeaveThatDay(tenantId, me.id, swap.work_date, tz)) return fail(res, 409, "actor_on_leave")
      if (swap.mode === "swap_date" && swap.target_work_date) {
        if (await onLeaveThatDay(tenantId, swap.requester_emp_id, swap.target_work_date, tz)) {
          return fail(res, 409, "requester_on_leave")
        }
      }

      const { data, error } = await supabaseAdmin.rpc("duty_swap_accept", {
        p_tenant_id: tenantId,
        p_swap_id: id,
        p_actor_emp_id: me.id,
        p_today: today,
      })
      if (error) {
        if (isSwapTableMissing(error)) return fail(res, 503, "duty_swap_not_ready")
        const code = Object.keys(ERROR_MESSAGES).find((c) => error.message.includes(c))
        if (code) return fail(res, 409, code)
        throw new Error(`POST /duty-swaps/${id}/accept (rpc): ${error.message}`)
      }

      await writeAuditLog({
        tenantId,
        tableName: "duty_swap_requests",
        recordId: id,
        action: "UPDATE",
        newRow: { status: "accepted", acceptedByEmpId: me.id, result: data },
        actorEmpId: me.id,
        context: "POST /duty-swaps/:id/accept — 同意換班，排班已更新",
      })

      const names = await namesOf(tenantId, [me.id, swap.requester_emp_id])
      const myName = names.get(me.id) ?? "同事"
      await enqueue({
        tenantId,
        employeeIds: [swap.requester_emp_id],
        type: "duty_swap",
        title: `換班成立（${describe(swap)}）`,
        body: `${myName} 已同意，排班表已自動更新。`,
        payload: { swapId: id, event: "accepted", recipientRole: "employee" },
      })
      const admins = (await hrAdminIds(tenantId)).filter((x) => x !== me.id && x !== swap.requester_emp_id)
      if (admins.length > 0) {
        await enqueue({
          tenantId,
          employeeIds: admins,
          type: "duty_swap",
          title: `換班成立（${describe(swap)}）`,
          body: `${names.get(swap.requester_emp_id) ?? "員工"} 與 ${myName} 換班完成，排班表已自動更新。紀錄在後台「值日／總機排班」頁下方。`,
          payload: { swapId: id, event: "accepted", recipientRole: "hr" },
        })
      }

      res.status(200).json({ result: data })
    } catch (err) {
      next(err)
    }
  },
)

/** POST /duty-swaps/:id/reject — 被指定的對象拒絕。 */
dutySwapsRouter.post(
  "/duty-swaps/:id/reject",
  requireAuth,
  requireTenant,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const id = req.params.id as string
    try {
      const me = await resolveSelf(tenantId, req.auth?.userId ?? "")
      if (!me) {
        res.status(403).json({ error: "forbidden" })
        return
      }
      const swap = await loadSwap(tenantId, id).catch((err: { code?: string; message?: string }) => {
        if (isSwapTableMissing(err)) return "missing" as const
        throw err
      })
      if (swap === "missing") return fail(res, 503, "duty_swap_not_ready")
      if (!swap) return fail(res, 404, "swap_not_found")
      const ownerId = await targetOwnerOf(tenantId, swap)
      if (!canDecide(swap, me.id, "reject", ownerId)) return fail(res, 403, "not_your_turn")

      const { data, error } = await supabaseAdmin
        .from("duty_swap_requests")
        .update({ status: "rejected", decided_at: new Date().toISOString() })
        .eq("tenant_id", tenantId)
        .eq("id", id)
        .eq("status", "pending")
        .select("id")
        .maybeSingle()
      if (error) throw new Error(`POST /duty-swaps/${id}/reject: ${error.message}`)
      if (!data) return fail(res, 409, "swap_not_pending")

      await writeAuditLog({
        tenantId,
        tableName: "duty_swap_requests",
        recordId: id,
        action: "UPDATE",
        newRow: { status: "rejected" },
        actorEmpId: me.id,
        context: "POST /duty-swaps/:id/reject — 拒絕換班",
      })
      const names = await namesOf(tenantId, [me.id])
      await enqueue({
        tenantId,
        employeeIds: [swap.requester_emp_id],
        type: "duty_swap",
        title: `換班被拒絕（${describe(swap)}）`,
        body: `${names.get(me.id) ?? "同事"} 無法跟你換這班，可以改找別人或開放認領。`,
        payload: { swapId: id, event: "rejected", recipientRole: "employee" },
      })
      res.status(200).json({ id, status: "rejected" })
    } catch (err) {
      next(err)
    }
  },
)

/** POST /duty-swaps/:id/cancel — 申請人取消。 */
dutySwapsRouter.post(
  "/duty-swaps/:id/cancel",
  requireAuth,
  requireTenant,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const id = req.params.id as string
    try {
      const me = await resolveSelf(tenantId, req.auth?.userId ?? "")
      if (!me) {
        res.status(403).json({ error: "forbidden" })
        return
      }
      const swap = await loadSwap(tenantId, id).catch((err: { code?: string; message?: string }) => {
        if (isSwapTableMissing(err)) return "missing" as const
        throw err
      })
      if (swap === "missing") return fail(res, 503, "duty_swap_not_ready")
      if (!swap) return fail(res, 404, "swap_not_found")
      if (!canDecide(swap, me.id, "cancel")) return fail(res, 403, "not_your_turn")

      const { data, error } = await supabaseAdmin
        .from("duty_swap_requests")
        .update({ status: "cancelled", decided_at: new Date().toISOString() })
        .eq("tenant_id", tenantId)
        .eq("id", id)
        .eq("status", "pending")
        .select("id")
        .maybeSingle()
      if (error) throw new Error(`POST /duty-swaps/${id}/cancel: ${error.message}`)
      if (!data) return fail(res, 409, "swap_not_pending")

      await writeAuditLog({
        tenantId,
        tableName: "duty_swap_requests",
        recordId: id,
        action: "UPDATE",
        newRow: { status: "cancelled" },
        actorEmpId: me.id,
        context: "POST /duty-swaps/:id/cancel — 取消換班申請",
      })
      const counterpartId = swap.mode === "swap_date" ? await targetOwnerOf(tenantId, swap) : swap.target_emp_id
      if (counterpartId && counterpartId !== me.id) {
        const names = await namesOf(tenantId, [me.id])
        await enqueue({
          tenantId,
          employeeIds: [counterpartId],
          type: "duty_swap",
          title: `換班申請已取消（${describe(swap)}）`,
          body: `${names.get(me.id) ?? "同事"} 已取消這筆換班，不用再處理。`,
          payload: { swapId: id, event: "cancelled", recipientRole: "employee" },
        })
      }
      res.status(200).json({ id, status: "cancelled" })
    } catch (err) {
      next(err)
    }
  },
)

/** GET /duty-swaps/admin — HR 換班紀錄（最近 100 筆，含待處理）。 */
dutySwapsRouter.get(
  "/duty-swaps/admin",
  requireAuth,
  requireTenant,
  requireCapability("general.duty", "edit"),
  async (_req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    try {
      const tz = await getTenantTimezone(tenantId)
      const today = todayKey(tz)
      const { data, error } = await supabaseAdmin
        .from("duty_swap_requests")
        .select(SWAP_COLS)
        .eq("tenant_id", tenantId)
        .order("created_at", { ascending: false })
        .limit(100)
      if (error) {
        if (isSwapTableMissing(error)) {
          res.status(200).json({ ready: false, swaps: [], message: ERROR_MESSAGES.duty_swap_not_ready })
          return
        }
        throw new Error(`GET /duty-swaps/admin: ${error.message}`)
      }
      const swaps = await enrichSwaps(tenantId, (data ?? []) as SwapRow[], today)
      res.status(200).json({ ready: true, swaps })
    } catch (err) {
      next(err)
    }
  },
)
