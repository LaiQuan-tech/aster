import { AsyncLocalStorage } from "node:async_hooks"

/**
 * 每個 HTTP 請求一份的「操作者情境」（AsyncLocalStorage）。
 *
 * 用途：讓 `lib/supabase.ts` 的 fetch 包裝在每次打 PostgREST 時自動夾帶
 * `x-actor-emp-id`／`x-actor-route` 兩個 header，DB trigger `audit_row()`
 * （sql/0033 [A]）再從 GUC `request.headers` 讀出來寫進 audit_logs 的
 * actor_emp_id／context——於是「誰改的」由資料庫層記錄，不必每支 route 自己補。
 *
 * 流程：
 *   app.ts 的全域 middleware `runWithRequestContext({ route }, next)` 開一個 store
 *   → 任一處查到呼叫者 employee 時 `setActor(emp.id)`（middleware/role.ts、
 *     middleware/scope.ts resolveSelf、requests.ts 私有 resolveSelf）
 *   → 之後同一請求內所有 supabaseAdmin 呼叫都帶 header。
 *
 * 沒有 store（cron／測試直接呼叫 supabaseAdmin／啟動期）→ getRequestContext()
 * 回 undefined，fetch 不加 header，trigger 記 null——「不誤記」比「一定要記」重要。
 *
 * `route` 允許給函式：Express 的 `req.route.path`（`/employees/:id` 這種 pattern）
 * 要等 route 層 match 之後才有，全域 middleware 當下拿不到，所以延遲到真正
 * 打 DB 的那一刻才解析。
 */
export interface RequestContext {
  actorEmpId?: string
  /** 本請求解出、但已非在職的呼叫者 employee id（小寫；lib/actor-status.ts）。 */
  inactiveActorEmpIds?: string[]
  /** 本請求因權限總覽的設定、只能以一般員工身分行事的呼叫者（小寫；middleware/matrix-guard.ts）。 */
  restrictedActorEmpId?: string
  route?: string | (() => string | undefined)
  /**
   * 請求內 memo（只活在本請求；跨請求不共用——HR 改設定後下一個請求一定讀到新值）。
   * key 由呼叫端自訂前綴（例如 `caller|<tenant>|<user>`、`tenantFeatures|<tenant>`、`ruleConfigRows|<tenant>`）。
   */
  memo?: Map<string, Promise<unknown>>
}

export interface ResolvedRequestContext {
  actorEmpId?: string
  restrictedActorEmpId?: string
  inactiveActorEmpIds?: string[]
  route?: string
}

const storage = new AsyncLocalStorage<RequestContext>()

export function runWithRequestContext<T>(ctx: RequestContext, fn: () => T): T {
  return storage.run(ctx, fn)
}

/** 記下呼叫者的 employee id；沒有 store（非請求情境）或空值時靜默略過。 */
export function setActor(empId: string | null | undefined): void {
  const store = storage.getStore()
  if (store && empId) store.actorEmpId = empId
}

/** 記下本請求的呼叫者已非在職（lib/actor-status.ts actorRoleOf）；沒有 store 時靜默略過。 */
export function markActorInactive(empId: string | null | undefined): void {
  const store = storage.getStore()
  if (!store || !empId) return
  const key = empId.toLowerCase()
  store.inactiveActorEmpIds = store.inactiveActorEmpIds ? [...new Set([...store.inactiveActorEmpIds, key])] : [key]
}

/** 本請求把呼叫者當一般員工（權限總覽收緊；lib/actor-status.ts actorRoleOf 會讀）；沒有 store 時靜默略過。 */
export function restrictActorToEmployee(empId: string): void {
  const store = storage.getStore()
  if (store) store.restrictedActorEmpId = empId.toLowerCase()
}

export function getRequestContext(): ResolvedRequestContext | undefined {
  const store = storage.getStore()
  if (!store) return undefined
  let route: string | undefined
  try {
    route = typeof store.route === "function" ? store.route() : store.route
  } catch {
    route = undefined
  }
  return { actorEmpId: store.actorEmpId, route: route || undefined, inactiveActorEmpIds: store.inactiveActorEmpIds, restrictedActorEmpId: store.restrictedActorEmpId }
}

/**
 * 同一個請求內同一個 key 只載入一次（AsyncLocalStorage store 上的 memo）。
 *
 * - 沒有請求情境（cron、單元測試直接呼叫）→ 每次都直接呼叫 `load()`，行為與沒有 memo 時完全相同。
 * - `load()` 丟錯，或 `keep(result)` 回 false（例如 PostgREST 回了 error）→ 不留在 memo，下一次呼叫重新載入，
 *   與沒有 memo 時一樣（暫時性錯誤不會黏住整個請求）。
 * - 只做**請求內**快取，不跨請求：設定被改掉後，下一個請求一定讀到新值。
 */
export function requestMemo<T>(key: string, load: () => Promise<T>, keep: (value: T) => boolean = () => true): Promise<T> {
  const store = storage.getStore()
  if (!store) return load()
  const memo = (store.memo ??= new Map<string, Promise<unknown>>())
  const hit = memo.get(key) as Promise<T> | undefined
  if (hit) return hit
  const pending = load()
  memo.set(key, pending)
  pending.then(
    (value) => {
      if (!keep(value) && memo.get(key) === pending) memo.delete(key)
    },
    () => {
      if (memo.get(key) === pending) memo.delete(key)
    },
  )
  return pending
}

/** 本請求內改寫了資料（例如 PUT 租戶設定）→ 丟掉 key 以 `prefix` 開頭的 memo，之後同一請求再讀會重新查。 */
export function forgetRequestMemo(prefix: string): void {
  const memo = storage.getStore()?.memo
  if (!memo) return
  for (const key of [...memo.keys()]) if (key.startsWith(prefix)) memo.delete(key)
}
