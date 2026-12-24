import { sql } from "drizzle-orm"
import { pgTable, uuid, text, date, timestamp, integer, jsonb, index, uniqueIndex, check } from "drizzle-orm/pg-core"
import { tenants } from "./tenants"
import { employees } from "./employees"

/**
 * 法規更新監測（migration 0170 ＝ sql/0160，2026-12-24）。政府資料全平台共用一份，三張表都沒有 tenant_id；
 * RLS 開啟不給 policy，只走 API 的 service role。只作提醒，不改費率或計薪。
 */
export const lawWatchSources = pgTable(
  "law_watch_sources",
  {
    /** apps/api services/law-watch/sources.ts 的來源代碼。 */
    id: text("id").primaryKey(),
    status: text("status").notNull().default("pending"),
    lastAttemptAt: timestamp("last_attempt_at", { withTimezone: true }),
    lastSuccessAt: timestamp("last_success_at", { withTimezone: true }),
    amendedOn: date("amended_on"),
    snapshot: jsonb("snapshot"),
    /** 連續失敗「天數」（同一天多次失敗只算一次）。 */
    consecutiveFailures: integer("consecutive_failures").notNull().default(0),
    lastFailedOn: date("last_failed_on"),
    lastError: text("last_error"),
    failureAlertedAt: timestamp("failure_alerted_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    statusChk: check("law_watch_sources_status_chk", sql`${table.status} IN ('pending', 'ok', 'failed')`),
  }),
)

export const lawWatchChanges = pgTable(
  "law_watch_changes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    sourceId: text("source_id")
      .notNull()
      .references(() => lawWatchSources.id),
    fingerprint: text("fingerprint").notNull(),
    amendedOn: date("amended_on"),
    previousAmendedOn: date("previous_amended_on"),
    summary: text("summary").notNull(),
    items: jsonb("items").notNull().default([]),
    officialUrl: text("official_url").notNull(),
    detectedAt: timestamp("detected_at", { withTimezone: true }).notNull().defaultNow(),
    notifiedAt: timestamp("notified_at", { withTimezone: true }),
    status: text("status").notNull().default("open"),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    resolvedByTenantId: uuid("resolved_by_tenant_id").references(() => tenants.id),
    resolvedByEmpId: uuid("resolved_by_emp_id").references(() => employees.id),
    resolveNote: text("resolve_note"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    sourceFingerprintUnique: uniqueIndex("law_watch_changes_source_fingerprint_uq").on(table.sourceId, table.fingerprint),
    statusIdx: index("law_watch_changes_status_idx").on(table.status, table.detectedAt.desc()),
    statusChk: check(
      "law_watch_changes_status_chk",
      sql`${table.status} IN ('open', 'resolved') AND (${table.status} = 'open' OR ${table.resolvedAt} IS NOT NULL)`,
    ),
  }),
)

export const lawWatchLocks = pgTable("law_watch_locks", {
  id: text("id").primaryKey(),
  holder: text("holder").notNull(),
  lockedUntil: timestamp("locked_until", { withTimezone: true }).notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
})

/** 查詢紀錄（migration 0190 ＝ sql/0180）：每次實際查詢官方網站一列；results＝每個來源讀到什麼。 */
export const lawWatchRuns = pgTable(
  "law_watch_runs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    trigger: text("trigger").notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
    finishedAt: timestamp("finished_at", { withTimezone: true }).notNull(),
    actorTenantId: uuid("actor_tenant_id").references(() => tenants.id, { onDelete: "set null" }),
    actorEmpId: uuid("actor_emp_id").references(() => employees.id, { onDelete: "set null" }),
    counts: jsonb("counts").notNull().default({}),
    results: jsonb("results").notNull().default([]),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    startedIdx: index("law_watch_runs_started_idx").on(table.startedAt.desc()),
    triggerChk: check("law_watch_runs_trigger_chk", sql`${table.trigger} IN ('cron', 'manual')`),
  }),
)
