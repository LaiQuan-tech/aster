"use client";

/** 加班超額另計區塊（原 /admin/overtime-settlements 整頁，2026-11-09 併入「費用與給付」；功能不變，月份預設跟頂部）。 */

import { useLoadSeq } from "@/lib/use-load-seq";
import { useCallback, useEffect, useMemo, useState } from "react";
import { StickyTableScroll } from "@/components/StickyTableScroll";
import { MoneyInput } from "@/components/MoneyInput";
import Link from "next/link";
import { Card, Empty, ErrorText, PrimaryButton } from "@/components/admin-ui";
import { CollapsibleCard } from "@/components/CollapsibleCard";
import { MonthPicker } from "@/components/MonthPicker";
import { apiDownload, apiErrorMessage } from "@/lib/api-client";
import { readEnumParam, readFlagParam, readPeriodParam } from "@/lib/boss-dashboard";
import { getEmployees, type Employee } from "@/lib/admin-api";
import { isVoidedBeyondCapDraft } from "@/lib/overtime-void";
import {
  OT_CHANNELS,
  OT_CHANNEL_LABEL,
  OT_SOURCE_LABEL,
  createOvertimeSettlement,
  getOvertimeSettlements,
  minutesLabel,
  money,
  overtimeAmountEdit,
  overtimeSettlementExportPath,
  patchOvertimeSettlement,
  payOvertimeSettlement,
  todayKey,
  type OvertimeChannel,
  type OvertimeSettlement,
} from "@/lib/cash-payouts-api";

import { EmployeeCombobox } from "@/components/EmployeeCombobox";
import { employedInPeriod, monthRange } from "@/lib/employee-status";
import { employeeOptionsOf } from "@/lib/employee-combobox";
/**
 * 加班超額另計（M1，2026-09-22 業主決策 1）。月加班超過上限（預設 40 小時）的分鐘
 * **不進薪資單**——出勤月表核准時自動在這裡開一列草稿，由老闆／HR 另以現金、補休或
 * 併入薪資給付。付款後整列凍結。
 *
 * 預設只看草稿：漏標記付款＝漏付錢，所以清單預設篩掉已付款的列（§3.7 的風險對策）。
 * 端點由 WP1 實作（`routes/overtime-settlements.ts`），這頁照 §3.2 的契約呼叫。
 */

const inputCls =
  "w-full rounded-md border border-gray-300 px-3 py-2 text-sm focus:border-gray-400 focus:outline-none";
const labelCls = "mb-1 block text-xs font-medium text-gray-500";

type StatusFilter = "draft" | "paid" | "all";

export function OvertimeSection({
  period: hubPeriod,
  refreshKey = 0,
  onChanged,
}: {
  /** 合併頁頂部的月份；切換時這區跟著換（這區仍可自己再選）。 */
  period: string;
  refreshKey?: number;
  onChanged?: () => void;
}) {
  const [period, setPeriod] = useState(hubPeriod);
  useEffect(() => {
    setPeriod(hubPeriod);
  }, [hubPeriod]);
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("draft");
  // 首頁「待發加班另計」帶 ?status=draft&period=YYYY-MM 過來：掛載時先套網址篩選再載入。
  const [queryReady, setQueryReady] = useState(false);
  useEffect(() => {
    const search = window.location.search;
    const p = readPeriodParam(search);
    if (p) setPeriod(p);
    const st = readEnumParam<StatusFilter>(search, "status", ["draft", "paid", "all"]);
    if (st) setStatusFilter(st);
    if (readFlagParam(search, "all")) setAllMonths(true);
    setQueryReady(true);
  }, []);
  // 依員工篩選（2026-10-13）：選了員工可勾「所有月份」看他歷月的另計明細。
  const [filterEmpId, setFilterEmpId] = useState("");
  const [allMonths, setAllMonths] = useState(false);
  // 「所有月份」：選了員工時看他歷月明細；或狀態是「未付款」時不選員工也能看全部月份的草稿（首頁「待發加班另計」帶 ?all=1）。
  const allMonthsAvailable = !!filterEmpId || statusFilter === "draft";
  const showAllMonths = allMonthsAvailable && allMonths;
  const [rows, setRows] = useState<OvertimeSettlement[]>([]);
  // 系統金額與手改金額分開存（資料庫更新 0213 套用後 API 才回 true）；false＝畫面照舊只有一個金額。
  const [overrideEnabled, setOverrideEnabled] = useState(false);
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);

  // 手動補登
  const [manualEmpId, setManualEmpId] = useState("");
  const [manualMinutes, setManualMinutes] = useState("");
  const [manualAmount, setManualAmount] = useState("");
  const [manualChannel, setManualChannel] = useState<OvertimeChannel>("cash");
  const [manualNote, setManualNote] = useState("");

  useEffect(() => {
    getEmployees()
      .then((r) => setEmployees(r.employees))
      .catch(() => setEmployees([]));
  }, []);

  const [loadFailed, setLoadFailed] = useState(false);
  const beginLoad = useLoadSeq(period, statusFilter, filterEmpId, showAllMonths);
  const load = useCallback(async () => {
    const isLatest = beginLoad();
    if (!isLatest()) return;
    setLoading(true);
    try {
      const res = await getOvertimeSettlements({
        ...(showAllMonths ? {} : { period }),
        ...(statusFilter === "all" ? {} : { status: statusFilter }),
        ...(filterEmpId ? { employeeId: filterEmpId } : {}),
      });
      if (!isLatest()) return;
      setLoadFailed(false);
      setRows(res.settlements);
      setOverrideEnabled(!!res.overrideEnabled);
      setError(null);
    } catch (err) {
      if (!isLatest()) return;
      setLoadFailed(true);
      setRows([]);
      setError(apiErrorMessage(err, "載入失敗"));
    } finally {
      if (isLatest()) setLoading(false);
    }
  }, [period, statusFilter, filterEmpId, showAllMonths, beginLoad]);

  useEffect(() => {
    if (!queryReady) return;
    void load();
  }, [load, queryReady, refreshKey]);

  const empLabel = useCallback(
    (row: OvertimeSettlement) => {
      const fromApi = row.employee_name
        ? row.emp_no
          ? `${row.emp_no} · ${row.employee_name}`
          : row.employee_name
        : null;
      if (fromApi) return fromApi;
      const e = employees.find((x) => x.id === row.employee_id);
      if (!e) return row.employee_id.slice(0, 8);
      return e.emp_no ? `${e.emp_no} · ${e.name}` : e.name;
    },
    [employees],
  );

  const totals = useMemo(() => {
    // 月表重開時作廢的草稿（0 分 0 元＋作廢註記）不是待發的錢：另外列筆數（分鐘、金額本來就是 0）。
    const t = { minutes: 0, amount: 0, voided: 0 };
    for (const r of rows) {
      t.minutes += r.minutes ?? 0;
      t.amount += r.amount ?? 0;
      if (r.status !== "paid" && isVoidedBeyondCapDraft(r)) t.voided += 1;
    }
    return t;
  }, [rows]);

  async function onSaveRow(
    row: OvertimeSettlement,
    patch: { amount?: number | null; overrideReason?: string; channel?: OvertimeChannel; note?: string | null },
  ) {
    try {
      const res = await patchOvertimeSettlement(row.id, patch);
      setRows((prev) => prev.map((r) => (r.id === row.id ? res.settlement : r)));
      setError(null);
      onChanged?.();
    } catch (err) {
      setError(apiErrorMessage(err, "儲存失敗"));
      void load();
    }
  }

  async function onPay(row: OvertimeSettlement, paidOn: string) {
    if (!confirm(`確定標記「${empLabel(row)}」${row.period} 這筆已付款？付款後整列凍結。`)) return;
    setBusy(true);
    try {
      await payOvertimeSettlement(row.id, {
        paidOn,
        channel: (row.channel as OvertimeChannel) ?? "cash",
        amount: row.amount,
      });
      setMsg(`已標記付款：${empLabel(row)}`);
      setError(null);
      await load();
      onChanged?.();
    } catch (err) {
      setError(apiErrorMessage(err, "標記付款失敗"));
    } finally {
      setBusy(false);
    }
  }

  async function onManualCreate() {
    if (!manualEmpId || !manualMinutes) return;
    setBusy(true);
    setMsg(null);
    try {
      await createOvertimeSettlement({
        employeeId: manualEmpId,
        period,
        minutes: Number(manualMinutes),
        amount: manualAmount ? Number(manualAmount) : null,
        channel: manualChannel,
        note: manualNote || null,
      });
      setManualEmpId("");
      setManualMinutes("");
      setManualAmount("");
      setManualNote("");
      setMsg("已補登一筆");
      setError(null);
      await load();
      onChanged?.();
    } catch (err) {
      setError(apiErrorMessage(err, "補登失敗"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      {error && (
        <div className="mb-3">
          <ErrorText>{error}</ErrorText>
        </div>
      )}

      <Card>
        <div className="mb-3 flex flex-wrap items-end gap-3">
          <div>
            <label className={labelCls}>月份</label>
            <MonthPicker value={period} onChange={setPeriod} disabled={busy || showAllMonths} />
          </div>
          <div>
            <label className={labelCls}>員工</label>
            <EmployeeCombobox
              // 查歷史：在職者＋該月仍在職的離職者（「全部月份」時全列），離職者標「已離職」。
              options={employeeOptionsOf(
                showAllMonths ? employees : employedInPeriod(employees, ...monthRange(period), [filterEmpId]),
              )}
              value={filterEmpId}
              onChange={(id) => {
                setFilterEmpId(id);
                if (!id && statusFilter !== "draft") setAllMonths(false);
              }}
              emptyLabel="全部員工"
              ariaLabel="員工"
            />
          </div>
          {allMonthsAvailable && (
            <label className="flex items-center gap-1.5 pb-2 text-sm text-gray-600">
              <input type="checkbox" checked={allMonths} onChange={(e) => setAllMonths(e.target.checked)} />
              所有月份
            </label>
          )}
          <div>
            <label className={labelCls}>狀態</label>
            <select
              className={inputCls}
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value as StatusFilter)}
            >
              <option value="draft">未付款（草稿）</option>
              <option value="paid">已付款</option>
              <option value="all">全部</option>
            </select>
          </div>
          <PrimaryButton type="button" onClick={() => void load()} disabled={busy}>
            查詢
          </PrimaryButton>
          <button
            type="button"
            onClick={() =>
              apiDownload(overtimeSettlementExportPath(period), `加班超額另計_${period}.xlsx`).catch((e) =>
                setError(e.message),
              )
            }
            className="rounded-md border border-gray-300 px-4 py-2 text-sm font-medium text-gray-700"
          >
            匯出 xlsx
          </button>
          {msg && <span className="text-sm text-green-600">{msg}</span>}
          <Link href="/admin/attendance-statements" className="ml-auto text-sm text-gray-500 hover:underline">
            超額分鐘從哪來？看出勤月表 →
          </Link>
        </div>

        <p className="mb-4 text-xs text-gray-400">
          這就是 C 單：月加班超過上限（預設 40 小時）的分鐘不計入薪資單的加班費，核准出勤月表時自動列在這裡。
          逐筆決定給付方式（現金／補休／併入薪資）與金額，付款後整列凍結、不能再改。
          {overrideEnabled && " 金額是系統依月表算的，可以直接改（要寫原因）。之後月表重開再核准：系統算的數字沒變，你改的金額會留著；超額時數變了，改的金額不會沿用，要重新確認。"}
        </p>

        <div className="mb-4 grid grid-cols-2 gap-3">
          <Stat label="超額時數合計" value={minutesLabel(totals.minutes)} tone="orange" />
          <Stat label="金額合計" value={money(totals.amount)} tone="emerald" />
        </div>
        {totals.voided > 0 ? (
          <p className="-mt-2 mb-4 text-xs text-gray-400">
            另有 {totals.voided} 筆已作廢（月表重開，待重新核准後重算）。
          </p>
        ) : null}

        {loading ? (
          <Empty>載入中…</Empty>
        ) : rows.length === 0 ? (
          <Empty>{loadFailed ? "讀不到資料，請重試" : `${showAllMonths ? (filterEmpId ? "這位員工" : "所有月份") : period} 沒有需要另行給付的加班超額（月表核准後才會產生）`}</Empty>
        ) : (
          <StickyTableScroll>
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-gray-200 text-xs text-gray-500">
                  <th className="py-2 pr-3">員工</th>
                  <th className="py-2 pr-3">來源</th>
                  <th className="py-2 pr-3 text-right">超額時數</th>
                  <th className="py-2 pr-3">給付方式</th>
                  <th className="py-2 pr-3 text-right">金額</th>
                  <th className="py-2 pr-3">備註</th>
                  <th className="py-2 pr-3">狀態</th>
                  <th className="py-2">操作</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <SettlementRow
                    key={r.id}
                    row={r}
                    label={showAllMonths ? `${r.period}　${empLabel(r)}` : empLabel(r)}
                    busy={busy}
                    overrideEnabled={overrideEnabled}
                    onSave={onSaveRow}
                    onPay={onPay}
                  />
                ))}
              </tbody>
            </table>
          </StickyTableScroll>
        )}
      </Card>

      <CollapsibleCard
        title="手動補登一筆"
        hint={<>月表沒抓到、或另有協議要另行給付的加班時數，可以直接補一筆在 {period}。</>}
      >
        <div className="flex flex-wrap items-end gap-3">
          <div className="min-w-56">
            <label className={labelCls}>員工</label>
            <EmployeeCombobox
              // 補登加班：在職者＋該月仍在職的離職者（離職當月仍要能補）。
              options={employeeOptionsOf(employedInPeriod(employees, ...monthRange(period), [manualEmpId]))}
              value={manualEmpId}
              onChange={setManualEmpId}
              emptyLabel="請選擇"
              ariaLabel="員工"
            />
          </div>
          <div>
            <label className={labelCls}>分鐘</label>
            <input
              type="number"
              min={0}
              className={inputCls}
              value={manualMinutes}
              onChange={(e) => setManualMinutes(e.target.value)}
            />
          </div>
          <div>
            <label className={labelCls}>給付方式</label>
            <select
              className={inputCls}
              value={manualChannel}
              onChange={(e) => setManualChannel(e.target.value as OvertimeChannel)}
            >
              {OT_CHANNELS.map((c) => (
                <option key={c} value={c}>
                  {OT_CHANNEL_LABEL[c]}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className={labelCls}>金額（選填）</label>
            <MoneyInput
              className={inputCls}
              value={manualAmount}
              onValueChange={(v) => setManualAmount(v)}
            />
          </div>
          <div className="min-w-48">
            <label className={labelCls}>備註</label>
            <input className={inputCls} value={manualNote} onChange={(e) => setManualNote(e.target.value)} />
          </div>
          <PrimaryButton
            type="button"
            onClick={() => void onManualCreate()}
            disabled={busy || !manualEmpId || !manualMinutes}
          >
            補登
          </PrimaryButton>
        </div>
      </CollapsibleCard>
    </>
  );
}

function Stat({ label, value, tone }: { label: string; value: string; tone: "emerald" | "orange" }) {
  const cls = {
    emerald: ["bg-emerald-50", "text-emerald-600", "text-emerald-700"],
    orange: ["bg-orange-50", "text-orange-600", "text-orange-700"],
  }[tone];
  return (
    <div className={`rounded-xl p-4 ${cls[0]}`}>
      <p className={`text-xs ${cls[1]}`}>{label}</p>
      <p className={`mt-1 text-xl font-semibold ${cls[2]}`}>{value}</p>
    </div>
  );
}

function SettlementRow({
  row,
  label,
  busy,
  overrideEnabled,
  onSave,
  onPay,
}: {
  row: OvertimeSettlement;
  label: string;
  busy: boolean;
  /** 系統金額與手改金額分開存（只對月表自動產生的列有意義）。 */
  overrideEnabled: boolean;
  onSave: (
    row: OvertimeSettlement,
    patch: { amount?: number | null; overrideReason?: string; channel?: OvertimeChannel; note?: string | null },
  ) => Promise<void>;
  onPay: (row: OvertimeSettlement, paidOn: string) => Promise<void>;
}) {
  const paid = row.status === "paid";
  const voided = isVoidedBeyondCapDraft(row);
  const [amount, setAmount] = useState(row.amount === null ? "" : String(row.amount));
  const [note, setNote] = useState(row.note ?? "");
  const [paidOn, setPaidOn] = useState(todayKey());
  const [reason, setReason] = useState(row.override_reason ?? "");
  // 月表自動產生的列：系統金額與手改金額分開顯示，改金額要寫原因、按儲存（不是離開輸入框就存）。
  const split = overrideEnabled && row.source === "beyond_cap";
  const overridden = split && row.override_amount != null;
  const edit = overtimeAmountEdit(row, amount, reason);

  useEffect(() => {
    setAmount(row.amount === null ? "" : String(row.amount));
    setNote(row.note ?? "");
    setReason(row.override_reason ?? "");
  }, [row.amount, row.note, row.override_reason]);

  return (
    <tr className="border-b border-gray-50">
      <td className="py-2 pr-3 font-medium text-gray-800">{label}</td>
      <td className="py-2 pr-3 text-xs text-gray-500">{OT_SOURCE_LABEL[row.source] ?? row.source}</td>
      <td className="py-2 pr-3 text-right font-medium text-orange-700">{minutesLabel(row.minutes)}</td>
      <td className="py-2 pr-3">
        {paid || voided ? (
          <span className="text-gray-600">{OT_CHANNEL_LABEL[row.channel as OvertimeChannel] ?? row.channel}</span>
        ) : (
          <select
            value={row.channel}
            onChange={(e) => void onSave(row, { channel: e.target.value as OvertimeChannel })}
            className="rounded-md border border-gray-300 px-2 py-1 text-sm focus:border-gray-400 focus:outline-none"
          >
            {OT_CHANNELS.map((c) => (
              <option key={c} value={c}>
                {OT_CHANNEL_LABEL[c]}
              </option>
            ))}
          </select>
        )}
      </td>
      <td className="py-2 pr-3 text-right">
        {paid ? (
          <>
            <span className="font-semibold text-emerald-700">{money(row.amount)}</span>
            {overridden && (
              <div className="mt-0.5 text-xs text-gray-500">
                系統算 {money(row.calculated_amount)} → 改為 {money(row.override_amount)}
                {row.override_reason ? `（原因：${row.override_reason}）` : ""}
              </div>
            )}
          </>
        ) : voided ? (
          // 作廢中整列不能改、不能付（API 會擋）：月表重新核准後才重算。
          <div className="text-xs text-gray-500">
            月表重新核准後重算
            {overridden && <div>你改的金額 {money(row.override_amount)} 先留著；重新核准後超額時數沒變才會帶回</div>}
          </div>
        ) : split ? (
          <div className="flex flex-col items-end gap-1">
            <MoneyInput
              allowDecimal
              value={amount}
              onValueChange={(v) => setAmount(v)}
              aria-label="金額"
              className="w-28 rounded-md border border-gray-300 px-2 py-1 text-right text-sm focus:border-gray-400 focus:outline-none"
            />
            <div className="text-xs text-gray-500">
              {row.calculated_amount == null
                ? "系統算不出來（缺薪資資料），請填金額並寫原因"
                : edit.manual
                  ? `系統算 ${money(row.calculated_amount)} → 改為 ${money(Number(amount))}`
                  : `系統算 ${money(row.calculated_amount)}`}
            </div>
            {overridden && !edit.dirty && row.override_reason && <div className="text-xs text-gray-500">原因：{row.override_reason}</div>}
            {edit.manual && (edit.dirty || !row.override_reason) && (
              <input
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                placeholder="改金額的原因（必填）"
                aria-label="改金額的原因"
                maxLength={300}
                className="w-44 rounded-md border border-gray-300 px-2 py-1 text-sm focus:border-gray-400 focus:outline-none"
              />
            )}
            <div className="flex gap-2 text-xs">
              {edit.dirty && (
                <button type="button" disabled={!edit.canSave} onClick={() => void onSave(row, edit.patch)} className="font-medium disabled:opacity-50" style={{ color: "var(--brand)" }}>
                  {edit.manual ? "儲存金額" : "儲存（用系統金額）"}
                </button>
              )}
              {overridden && row.calculated_amount != null && (
                <button type="button" onClick={() => void onSave(row, { amount: null })} className="text-gray-600 underline underline-offset-2">
                  還原成系統金額
                </button>
              )}
            </div>
          </div>
        ) : (
          <MoneyInput
            value={amount}
            onValueChange={(v) => setAmount(v)}
            onBlur={() => {
              const next = amount === "" ? null : Number(amount);
              if (next !== row.amount) void onSave(row, { amount: next });
            }}
            className="w-28 rounded-md border border-gray-300 px-2 py-1 text-right text-sm focus:border-gray-400 focus:outline-none"
          />
        )}
      </td>
      <td className="py-2 pr-3">
        {paid || voided ? (
          <span className="text-gray-500">{row.note ?? ""}</span>
        ) : (
          <input
            value={note}
            onChange={(e) => setNote(e.target.value)}
            onBlur={() => {
              if (note !== (row.note ?? "")) void onSave(row, { note: note || null });
            }}
            className="w-40 rounded-md border border-gray-300 px-2 py-1 text-sm focus:border-gray-400 focus:outline-none"
          />
        )}
      </td>
      <td className="py-2 pr-3">
        <span
          className={`rounded-full px-2 py-0.5 text-xs ${
            paid ? "bg-green-100 text-green-700" : voided ? "bg-gray-100 text-gray-500" : "bg-amber-100 text-amber-700"
          }`}
        >
          {paid ? `已付款 ${row.paid_on ?? ""}` : voided ? "已作廢（月表重開）" : "未付款"}
        </span>
      </td>
      <td className="py-2 whitespace-nowrap">
        {/* 作廢草稿等月表重新核准後重算，不給標記付款（避免付掉一筆 0 元列）。 */}
        {!paid && !voided && (
          <div className="flex items-center gap-2">
            <input
              type="date"
              value={paidOn}
              onChange={(e) => setPaidOn(e.target.value)}
              className="rounded-md border border-gray-300 px-2 py-1 text-sm focus:border-gray-400 focus:outline-none"
            />
            <button
              type="button"
              onClick={() => void onPay(row, paidOn)}
              disabled={busy}
              className="text-sm font-medium disabled:opacity-50"
              style={{ color: "var(--brand)" }}
            >
              標記付款
            </button>
          </div>
        )}
      </td>
    </tr>
  );
}
