"use client";

/**
 * 稽核紀錄（C1）：誰在什麼時候改了什麼。
 * 資料來自 audit_logs——DB trigger 自動寫、不可改不可刪；sql/0033 起也記操作者與端點。
 * 篩選：資料表（多選）／動作／操作者／日期範圍／關鍵字；列可展開看欄位前後值；keyset 翻頁。
 */
import { apiErrorMessage } from "@/lib/api-client";
import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { Button, Card, PrimaryButton, ErrorText, Empty, inputCls, labelCls } from "@/components/admin-ui";
import { AuditActionBadge, AuditDiffTable, actorLabel } from "@/components/AuditDrawer";
import { getEmployees, type Employee } from "@/lib/admin-api";
import {
  AUDIT_ACTION_LABELS,
  formatAuditTime,
  listAuditLogs,
  listAuditTables,
  type AuditAction,
  type AuditLog,
  type AuditLogsQuery,
  type AuditTable,
} from "@/lib/audit-api";

import { EmployeeCombobox } from "@/components/EmployeeCombobox";
import { employedInPeriod, employeeStatusNote } from "@/lib/employee-status";
import { CollapsibleFilters } from "@/components/CollapsibleFilters";
import { StickyTableScroll } from "@/components/StickyTableScroll";
import { appliedFilters } from "@/lib/filter-panel";
const PAGE_SIZE = 50;

/** 篩選器預設只展開常用的幾張表；其餘收在「更多」。 */
const PRIMARY_TABLES = new Set([
  "employees",
  "salary_structures",
  "payslips",
  "leave_requests",
  "approval_steps",
  "punch_records",
  "attendance_sheets",
  "projects",
  "contracts",
  "disbursements",
  "project_billings",
  "rule_configs",
  "announcements",
]);

export default function AuditLogsPage() {
  const [tables, setTables] = useState<AuditTable[]>([]);
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [metaError, setMetaError] = useState<string | null>(null);
  const [showAllTables, setShowAllTables] = useState(false);

  // 表單值（尚未送出）
  const [selTables, setSelTables] = useState<Set<string>>(new Set());
  const [action, setAction] = useState<AuditAction | "">("");
  const [actorEmpId, setActorEmpId] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [q, setQ] = useState("");

  // 已送出的查詢條件（翻頁沿用）
  const [applied, setApplied] = useState<AuditLogsQuery>({});
  const [logs, setLogs] = useState<AuditLog[]>([]);
  const [total, setTotal] = useState<number | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [openIds, setOpenIds] = useState<Set<string>>(new Set());

  useEffect(() => {
    let active = true;
    Promise.all([listAuditTables(), getEmployees()])
      .then(([t, e]) => {
        if (!active) return;
        setTables(t.tables);
        setEmployees(e.employees);
      })
      .catch((err) => {
        if (active) setMetaError(apiErrorMessage(err, "載入篩選選項失敗"));
      });
    return () => {
      active = false;
    };
  }, []);

  const runQuery = useCallback(async (query: AuditLogsQuery, next: string | null) => {
    setLoading(true);
    setError(null);
    try {
      const page = await listAuditLogs({ ...query, limit: PAGE_SIZE, cursor: next });
      setLogs((prev) => (next ? [...prev, ...page.logs] : page.logs));
      if (!next) setTotal(page.total);
      setCursor(page.nextCursor);
    } catch (err) {
      setError(apiErrorMessage(err, "查詢失敗"));
    } finally {
      setLoading(false);
    }
  }, []);

  // 進頁先載最近 50 筆
  useEffect(() => {
    void runQuery({}, null);
  }, [runQuery]);

  function onSearch(event: FormEvent) {
    event.preventDefault();
    const query: AuditLogsQuery = {
      table: [...selTables],
      action,
      actorEmpId: actorEmpId || undefined,
      from: from || undefined,
      to: to || undefined,
      q: q || undefined,
    };
    setApplied(query);
    setOpenIds(new Set());
    void runQuery(query, null);
  }

  function onReset() {
    setSelTables(new Set());
    setAction("");
    setActorEmpId("");
    setFrom("");
    setTo("");
    setQ("");
    setApplied({});
    setOpenIds(new Set());
    void runQuery({}, null);
  }

  function toggleTable(t: string) {
    setSelTables((prev) => {
      const next = new Set(prev);
      if (next.has(t)) next.delete(t);
      else next.add(t);
      return next;
    });
  }

  function toggleOpen(id: string) {
    setOpenIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  const visibleTables = useMemo(() => {
    // 有資料的排前面，其次常用表，其餘依對照表順序
    const sorted = [...tables].sort((a, b) => Number(b.recent) - Number(a.recent));
    if (showAllTables) return sorted;
    return sorted.filter((t) => t.recent || PRIMARY_TABLES.has(t.table) || selTables.has(t.table));
  }, [tables, showAllTables, selTables]);

  const employeeOptions = useMemo(
    // 查歷史：在職者＋查詢期間仍在職的離職者（沒填起日＝全列），離職者標「已離職」。
    () => employedInPeriod(employees, from, to, [actorEmpId]).sort((a, b) => a.name.localeCompare(b.name, "zh-Hant")),
    [employees, from, to, actorEmpId],
  );

  /** 折疊列上的「已套用條件」：以**已送出**的查詢為準（表單上改了還沒按查詢的不算）。 */
  const appliedTexts = useMemo(() => {
    const tableLabels = (applied.table ?? []).map((name) => tables.find((t) => t.table === name)?.label ?? name);
    const actor = employees.find((e) => e.id === applied.actorEmpId);
    return appliedFilters([
      ["資料表", tableLabels.join("、")],
      ["動作", applied.action ? AUDIT_ACTION_LABELS[applied.action] : ""],
      ["操作者", applied.actorEmpId ? (actor?.name ?? "已選") : ""],
      ["起日", applied.from],
      ["迄日", applied.to],
      ["關鍵字", applied.q],
    ]);
  }, [applied, employees, tables]);

  return (
    <div className="space-y-6">
      <p className="text-sm text-gray-600">
        系統所有資料的新增／修改／刪除都自動記錄在稽核表（audit_logs）：誰、何時、改了哪筆、舊值→新值。
        紀錄由資料庫層自動寫入，任何人（含系統管理員）都無法修改或刪除；身分證與銀行帳號只顯示末 4 碼。
      </p>
      <Card>
        {/* 篩選選項載入失敗：放在折疊區外面，收起時也看得到。 */}
        {metaError ? <div className="mb-3"><ErrorText>{metaError}</ErrorText></div> : null}
        <CollapsibleFilters pageKey="audit-logs" applied={appliedTexts} onClear={onReset}>
        <form onSubmit={onSearch} className="space-y-4">
          <div>
            <span className={labelCls}>資料表（可多選；不選＝全部）</span>
            <div className="flex flex-wrap gap-2">
              {visibleTables.map((t) => {
                const on = selTables.has(t.table);
                return (
                  <button
                    key={t.table}
                    type="button"
                    onClick={() => toggleTable(t.table)}
                    aria-pressed={on}
                    title={t.table}
                    className={`rounded-full border px-3 py-1 text-xs transition ${
                      on ? "border-transparent text-white" : "border-gray-300 bg-white text-gray-700 hover:bg-gray-50"
                    } ${!on && !t.recent ? "text-gray-400" : ""}`}
                    style={on ? { backgroundColor: "var(--brand)" } : undefined}
                  >
                    {t.label}
                  </button>
                );
              })}
              {tables.length > visibleTables.length && (
                <button type="button" onClick={() => setShowAllTables(true)} className="px-2 py-1 text-xs text-gray-500 hover:underline">
                  更多資料表…
                </button>
              )}
              {showAllTables && (
                <button type="button" onClick={() => setShowAllTables(false)} className="px-2 py-1 text-xs text-gray-500 hover:underline">
                  收合
                </button>
              )}
            </div>
          </div>

          <div className="grid gap-3 md:grid-cols-5">
            <div>
              <label htmlFor="audit-action" className={labelCls}>
                動作
              </label>
              <select id="audit-action" value={action} onChange={(e) => setAction(e.target.value as AuditAction | "")} className={inputCls}>
                <option value="">全部</option>
                <option value="INSERT">新增</option>
                <option value="UPDATE">更新</option>
                <option value="DELETE">刪除</option>
              </select>
            </div>
            <div>
              <label htmlFor="audit-actor" className={labelCls}>
                操作者
              </label>
              <EmployeeCombobox
                id="audit-actor"
                options={employeeOptions.map((e) => ({ id: e.id, label: `${e.name}${e.emp_no ? `（${e.emp_no}）` : ""}`, searchText: `${e.emp_no ?? ""} ${e.name}`, note: employeeStatusNote(e) }))}
                value={actorEmpId}
                onChange={setActorEmpId}
                emptyLabel="全部"
              />
            </div>
            <div>
              <label htmlFor="audit-from" className={labelCls}>
                起（含）
              </label>
              <input id="audit-from" type="date" value={from} onChange={(e) => setFrom(e.target.value)} className={inputCls} />
            </div>
            <div>
              <label htmlFor="audit-to" className={labelCls}>
                迄（含）
              </label>
              <input id="audit-to" type="date" value={to} onChange={(e) => setTo(e.target.value)} className={inputCls} />
            </div>
            <div>
              <label htmlFor="audit-q" className={labelCls}>
                關鍵字
              </label>
              <input
                id="audit-q"
                value={q}
                onChange={(e) => setQ(e.target.value)}
                placeholder="姓名／標題／單號／端點…"
                className={inputCls}
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <Button type="button" variant="secondary" className="md:min-h-10" onClick={onReset}>清除條件</Button>
            <PrimaryButton type="submit" disabled={loading}>查詢</PrimaryButton>
          </div>
        </form>
        </CollapsibleFilters>
      </Card>

      <Card>
        <p role="status" className="mb-3 text-sm text-gray-600">
          {total !== null ? (
            <>
              符合條件共 <strong className="text-gray-900">{total.toLocaleString()}</strong> 筆，已載入{" "}
              <strong className="text-gray-900">{logs.length}</strong> 筆
            </>
          ) : (
            <>
              已載入 <strong className="text-gray-900">{logs.length}</strong> 筆
            </>
          )}
          {cursor ? <span className="text-amber-700">，還有更多（捲到底按「載入更多」）</span> : logs.length > 0 ? "，已全部載入" : ""}
        </p>
        <ErrorText>{error}</ErrorText>
        {!loading && !error && logs.length === 0 && <Empty>沒有符合條件的稽核紀錄。</Empty>}
        {logs.length > 0 && (
          <StickyTableScroll label="稽核紀錄">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-gray-200 text-xs text-gray-500">
                  <th className="py-2 pr-4 font-medium">時間</th>
                  <th className="py-2 pr-4 font-medium">資料表</th>
                  <th className="py-2 pr-4 font-medium">動作</th>
                  <th className="py-2 pr-4 font-medium">操作者</th>
                  <th className="py-2 pr-4 font-medium">摘要</th>
                  <th className="py-2 font-medium" />
                </tr>
              </thead>
              <tbody>
                {logs.map((log) => {
                  const open = openIds.has(log.id);
                  return (
                    <AuditRow key={log.id} log={log} open={open} onToggle={() => toggleOpen(log.id)} />
                  );
                })}
              </tbody>
            </table>
          </StickyTableScroll>
        )}
        <div className="mt-4 flex items-center gap-4">
          {loading && <span className="text-sm text-gray-400">載入中…</span>}
          {!loading && cursor && (
            <button type="button" onClick={() => void runQuery(applied, cursor)} className="text-sm font-medium" style={{ color: "var(--brand)" }}>
              載入更多
            </button>
          )}
          {!loading && logs.length > 0 && (
            <span className="text-xs text-gray-400">
              已顯示 {logs.length} 筆{cursor ? "" : "（已到底）"}
            </span>
          )}
        </div>
      </Card>
    </div>
  );
}

function AuditRow({ log, open, onToggle }: { log: AuditLog; open: boolean; onToggle: () => void }) {
  return (
    <>
      <tr className="border-b border-gray-50 align-top">
        <td className="whitespace-nowrap py-3 pr-4 text-gray-600">{formatAuditTime(log.at)}</td>
        <td className="py-3 pr-4">
          <span className="text-gray-900">{log.tableLabel}</span>
          {log.tableLabel !== log.tableName && <span className="ml-1 text-xs text-gray-400">{log.tableName}</span>}
        </td>
        <td className="py-3 pr-4">
          <AuditActionBadge action={log.action} />
        </td>
        <td className="py-3 pr-4 text-gray-700">{actorLabel(log)}</td>
        <td className="py-3 pr-4">
          <p className="text-gray-900">{log.summary}</p>
          {log.context && <p className="mt-0.5 text-xs text-gray-400">{log.context}</p>}
        </td>
        <td className="whitespace-nowrap py-3">
          <button type="button" onClick={onToggle} className="text-sm font-medium" style={{ color: "var(--brand)" }}>
            {open ? "收合" : "詳細"}
          </button>
        </td>
      </tr>
      {open && (
        <tr className="border-b border-gray-100 bg-gray-50">
          <td colSpan={6} className="px-3 py-3">
            <div className="mb-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-gray-500">
              <span>
                來源：{log.source === "trigger" ? "資料庫觸發器（自動）" : "應用層補記"}
                {log.dbUser ? `・${log.dbUser}` : ""}
              </span>
              {log.recordId && <span>資料 ID：{log.recordId}</span>}
              <span>紀錄 ID：{log.id}</span>
            </div>
            <AuditDiffTable log={log} />
          </td>
        </tr>
      )}
    </>
  );
}
