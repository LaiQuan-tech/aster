"use client";

import { companySearchOptions } from "@/lib/entity-options";
import { SearchableSelect } from "@/components/SearchableSelect";
import { BOUND_SUBCONTRACT_LOCKED_NOTE, useCanManageBoundSubcontracts } from "@/lib/use-bound-subcontract-permission";
import { StickyTableScroll } from "@/components/StickyTableScroll";
import { Fragment, useState } from "react";
import { MoneyInput } from "@/components/MoneyInput";
import Link from "next/link";
import { Button, Card, PrimaryButton, ErrorText, Empty, inputCls } from "@/components/admin-ui";
import {
  putProjectSubcontractsWithRebind,
  putSubcontractPayments,
  humanizeSubcontractError,
  type Subcontract,
  type SubcontractPayment,
  type SubcontractKind,
  type Company,
} from "@/lib/projects-ext-api";
import { ManageOptionsButton } from "@/components/ManageOptions";
import { useOptionList } from "@/lib/option-lists-api";
import { SUBCONTRACT_DISCIPLINE_LIST_KEY, subcontractDisciplineOptions } from "@/lib/subcontract-discipline-options";
import { acceptSubcontractPayment } from "@/lib/disbursements-api";
import { openDisbursementHref } from "@/lib/disbursement-autofill";
import {
  SUBCONTRACT_KIND_OPTIONS,
  THRESHOLD_TIP,
  WITHHOLDING_TIP,
  isFirmKind,
  kindChangePatch,
  subcontractExtraPayload,
  withholdingHints,
} from "@/lib/subcontract-firm";
import { fmtMoney, toSubRows, type SubRow, type Setter } from "./shared";

interface SubcontractsCardProps {
  projectId: string;
  subDraft: SubRow[];
  setSubDraft: Setter<SubRow[]>;
  originalSubIds: string[];
  setOriginalSubIds: Setter<string[]>;
  savingSubs: boolean;
  setSavingSubs: Setter<boolean>;
  subsSavedAt: number | null;
  setSubsSavedAt: Setter<number | null>;
  expandedSub: string | null;
  setExpandedSub: Setter<string | null>;
  paymentsDraft: Record<string, SubcontractPayment[]>;
  setPaymentsDraft: Setter<Record<string, SubcontractPayment[]>>;
  originalPayments: Record<string, SubcontractPayment[]>;
  setOriginalPayments: Setter<Record<string, SubcontractPayment[]>>;
  savingPayments: string | null;
  setSavingPayments: Setter<string | null>;
  /** 全部公司（含已停用）；期款的公司下拉只列啟用的，加上該期目前已選的。唯讀顯示（已連動放款單）照原名。 */
  companies: Company[];
  /** migration 0089 已套用（false＝不開放「事務所」與代扣日期／發票欄；預設 true）。 */
  firmSupported?: boolean;
  /** 舊階段鎖定：不能移除下包（新增與金額在申請單，也已唯讀）；期款驗收與放款照常。 */
  projectLocked?: boolean;
  /** 能進「請款與放款」頁的人（會計／HR／平台管理員）才顯示「開放款單」捷徑。 */
  canOpenDisbursement?: boolean;
  error: string | null;
  setError: Setter<string | null>;
  load: () => Promise<void>;
}

/**
 * 副委託與協力技師（模組五）：下包／技師列表與每列展開的期款表。
 *
 * 2026-10-29 申請單改成整張表直接編輯後：發包單位、聯絡資料、項目、發包金額、請款依據與「新增」
 * 都改在上方申請單「發包單位」區塊；發包小計／其他支出／利潤／毛利率也看申請單右側。這張卡只留
 * 申請單做不到的：類型（下包工程／技師簽證費）、代扣率、起扣門檻、移除（要理由）、每列期款表
 * （驗收、匯款單、放款日、實付、放款公司、收據抬頭與編號）。「科別」「訂單類型」欄已移除（值原樣保留）。
 *
 * 2026-11-10 類型多「事務所」：事務所列顯示代扣率%／代扣日期／起扣門檻（＋代扣提醒），其他類型改顯示
 * 發票號碼／發票日期；存檔時不相關那組送 null（邏輯在 lib/subcontract-firm.ts）。提醒不擋存。
 *
 * M5（2026-09-23）期款表多一欄「驗收」：沒驗收的期別按「驗收確認」才會記
 * `accepted_on`，**沒驗收就不能放款**（放款專區建單／送簽／付款都會 409
 * `acceptance_required`）。驗收走獨立端點（不經整批「儲存期款」），所以表格上
 * 還沒存的編輯不會被它蓋掉。
 */
export function SubcontractsCard({
  projectId,
  subDraft,
  setSubDraft,
  originalSubIds,
  setOriginalSubIds,
  savingSubs,
  setSavingSubs,
  subsSavedAt,
  setSubsSavedAt,
  expandedSub,
  setExpandedSub,
  paymentsDraft,
  setPaymentsDraft,
  originalPayments,
  setOriginalPayments,
  savingPayments,
  setSavingPayments,
  companies,
  firmSupported = true,
  projectLocked = false,
  canOpenDisbursement = false,
  error,
  setError,
  load,
}: SubcontractsCardProps) {
  /** 正在送驗收確認的那一期（`subId:installmentNo`）。 */
  const [acceptingKey, setAcceptingKey] = useState<string | null>(null);
  const canManageBound = useCanManageBoundSubcontracts();
  const { items: disciplineItems } = useOptionList(SUBCONTRACT_DISCIPLINE_LIST_KEY);
  function patchSub(idx: number, patch: Partial<Subcontract>) {
    setSubDraft((rows) => rows.map((r, i) => (i === idx ? { ...r, ...patch } : r)));
  }
  function removeSubRow(idx: number) {
    setSubDraft((rows) => rows.filter((_, i) => i !== idx));
  }

  async function saveSubcontracts() {
    const removed = originalSubIds.filter((id) => !subDraft.some((r) => r.id === id));
    let deleteReason: string | undefined;
    if (removed.length > 0) {
      const r = window.prompt(`確定要移除 ${removed.length} 筆下包／技師？請填理由（有已付款期別的無法移除）`);
      if (!r?.trim()) return;
      deleteReason = r.trim();
    }
    setSavingSubs(true);
    setError(null);
    try {
      const body = subDraft.map((r) => ({
        ...(r.id ? { id: r.id } : {}),
        kind: r.kind,
        discipline: r.discipline?.trim() || null,
        vendorId: r.vendorId || null,
        vendorName: r.vendorName?.trim() || null,
        contact: r.contact?.trim() || null,
        item: r.item?.trim() || null,
        amount: r.amount || 0,
        billingBasis: r.billingBasis?.trim() || null,
        orderType: r.orderType || null,
        // 卡片不編輯的欄位原樣帶回（後端整批 PUT 沒帶就會清成 null）。
        contractId: r.contractId ?? null,
        ...(r.sortOrder !== undefined ? { sortOrder: r.sortOrder } : {}),
        withholdingRate: r.withholdingRate,
        withholdingThreshold: r.withholdingThreshold,
        // 0089：依類型只送相關那組（事務所＝代扣日期；其他＝發票），另一組送 null。
        ...subcontractExtraPayload(r),
        note: r.note?.trim() || null,
      }));
      // 第六輪：改綁另一家名冊廠商且有未付期款 → 跳輸入框問原因後重送。
      const res = await putProjectSubcontractsWithRebind(projectId, { subcontracts: body, deleteReason }, (m) => window.prompt(m));
      const rows = toSubRows(res.subcontracts);
      setSubDraft(rows);
      setOriginalSubIds(rows.map((r) => r.id).filter((x): x is string => !!x));
      setPaymentsDraft(Object.fromEntries(rows.filter((r) => r.id).map((r) => [r.id as string, r.payments ?? []])));
      setOriginalPayments(Object.fromEntries(rows.filter((r) => r.id).map((r) => [r.id as string, r.payments ?? []])));
      setSubsSavedAt(Date.now());
      await load();
    } catch (err) {
      setError(humanizeSubcontractError(err, "儲存副委託失敗"));
    } finally {
      setSavingSubs(false);
    }
  }

  function toggleExpand(subId: string) {
    setExpandedSub((cur) => (cur === subId ? null : subId));
  }
  function patchPayment(subId: string, idx: number, patch: Partial<SubcontractPayment>) {
    setPaymentsDraft((d) => ({ ...d, [subId]: (d[subId] ?? []).map((p, i) => (i === idx ? { ...p, ...patch } : p)) }));
  }
  function addPaymentRow(subId: string) {
    setPaymentsDraft((d) => {
      const cur = d[subId] ?? [];
      const nextNo = cur.reduce((m, p) => Math.max(m, p.installmentNo), 0) + 1;
      return { ...d, [subId]: [...cur, { installmentNo: nextNo, percentage: null, dueWhen: "", paidOn: null, paidAmount: null }] };
    });
  }
  function removePaymentRow(subId: string, idx: number) {
    setPaymentsDraft((d) => ({ ...d, [subId]: (d[subId] ?? []).filter((_, i) => i !== idx) }));
  }
  async function saveSubcontractPayments(subId: string) {
    const payments = paymentsDraft[subId] ?? [];
    const original = originalPayments[subId] ?? [];
    const unpaying = payments.some((p) => {
      const orig = original.find((o) => o.installmentNo === p.installmentNo);
      return !!orig?.paidOn && !p.paidOn;
    });
    let reason: string | undefined;
    if (unpaying) {
      const r = window.prompt("把已付款的期別改回未付，理由？");
      if (!r?.trim()) return;
      reason = r.trim();
    }
    setSavingPayments(subId);
    setError(null);
    try {
      const res = await putSubcontractPayments(projectId, subId, {
        payments: payments.map((p) => ({
          ...(p.id ? { id: p.id } : {}),
          installmentNo: p.installmentNo,
          percentage: p.percentage,
          dueWhen: p.dueWhen?.trim() || null,
          paidOn: p.paidOn || null,
          paidAmount: p.paidAmount,
          payingCompanyId: p.payingCompanyId || null,
          receiptIssuerCompanyId: p.receiptIssuerCompanyId || null,
          receiptRef: p.receiptRef?.trim() || null,
          note: p.note?.trim() || null,
        })),
        reason,
      });
      const nextPayments = res.subcontract.payments ?? [];
      setSubDraft((rows) => rows.map((r) => (r.id === subId ? { ...res.subcontract, _key: r._key, _origKind: res.subcontract.kind, _origRate: res.subcontract.withholdingRate } : r)));
      setPaymentsDraft((d) => ({ ...d, [subId]: nextPayments }));
      setOriginalPayments((d) => ({ ...d, [subId]: nextPayments }));
      await load();
    } catch (err) {
      setError(humanizeSubcontractError(err, "儲存期款失敗"));
    } finally {
      setSavingPayments(null);
    }
  }

  /** M5：單期驗收確認（獨立端點，只改這一期的驗收欄位，不動其他未存的編輯）。 */
  async function acceptPayment(subId: string, p: SubcontractPayment) {
    if (!p.id) {
      setError("這一期還沒儲存，請先按「儲存期款」再做驗收確認。");
      return;
    }
    const key = `${subId}:${p.installmentNo}`;
    setAcceptingKey(key);
    setError(null);
    try {
      const res = await acceptSubcontractPayment(projectId, subId, p.installmentNo);
      const stamp = (row: SubcontractPayment): SubcontractPayment =>
        row.installmentNo === p.installmentNo ? { ...row, acceptedOn: res.acceptedOn } : row;
      setPaymentsDraft((d) => ({ ...d, [subId]: (d[subId] ?? []).map(stamp) }));
      setOriginalPayments((d) => ({ ...d, [subId]: (d[subId] ?? []).map(stamp) }));
    } catch (err) {
      setError(humanizeSubcontractError(err, "驗收確認失敗"));
    } finally {
      setAcceptingKey(null);
    }
  }

  return (
    <Card>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-baseline gap-3">
          <h2 className="text-sm font-semibold text-gray-700">副委託與協力技師</h2>
          <ManageOptionsButton listKey={SUBCONTRACT_DISCIPLINE_LIST_KEY} label="管理專業科目" />
        </div>
        <span className="text-xs text-gray-400">{projectLocked ? "已鎖定：不能新增、移除下包或改發包金額。" : "新增、單位、聯絡、項目、金額、請款依據請在上方申請單「發包單位」修改。"}</span>
      </div>
      {subDraft.length === 0 ? (
        <Empty>尚無下包或技師——請在上方申請單「發包單位」直接填寫後儲存。</Empty>
      ) : (
        <div className="overflow-x-auto print:overflow-visible" data-testid="subcontracts-table-wrap">
          <table className="w-full min-w-[930px] text-sm print:min-w-0 print:text-[11px]">
            <thead>
              <tr className="border-b text-left text-gray-500">
                <th className="py-2 pr-2 min-w-[150px]">單位</th>
                <th className="py-2 pr-2 text-right">金額</th>
                <th className="py-2 pr-2 min-w-[110px]">專業科目</th>
                <th className="py-2 pr-2 min-w-[120px]">類型</th>
                <th className="py-2 pr-2 min-w-[130px]" title={WITHHOLDING_TIP}>
                  代扣率%／發票號碼 <span className="cursor-help text-gray-400" aria-label={WITHHOLDING_TIP}>ⓘ</span>
                </th>
                <th className="py-2 pr-2 min-w-[150px]">代扣日期／發票日期</th>
                <th className="py-2 pr-2 min-w-[100px] text-right" title={THRESHOLD_TIP}>起扣門檻</th>
                <th className="py-2 pr-2 print:hidden"></th>
              </tr>
            </thead>
            <tbody>
              {subDraft.map((row, idx) => (
                <Fragment key={row._key}>
                  <tr className="border-b last:border-0 align-top">
                    <td className="py-1.5 pr-2 text-gray-700">
                      {/* 單位、項目、金額只讀：改在上方申請單「發包單位」。 */}
                      {row.vendorName || <span className="text-gray-300">（未填單位）</span>}
                      {row.vendorCurrentName && <span className="block text-xs text-gray-500">現名：{row.vendorCurrentName}</span>}
                      {row.item && <span className="block text-xs text-gray-400">{row.item}</span>}
                    </td>
                    <td className="py-1.5 pr-2 text-right text-gray-700">{fmtMoney(row.amount)}</td>
                    <td className="py-1.5 pr-2">
                      <SearchableSelect options={subcontractDisciplineOptions(disciplineItems, row.discipline).map((label) => ({ id: label, label, searchText: label }))} value={row.discipline ?? ""} onChange={(id) => patchSub(idx, { discipline: id || null })} placeholder="輸入專業科目搜尋" emptyLabel="未指定" ariaLabel="專業科目" />
                    </td>
                    <td className="py-1.5 pr-2">
                      <select
                        className={inputCls}
                        aria-label="類型"
                        value={row.kind}
                        onChange={(e) => patchSub(idx, kindChangePatch(row, e.target.value as SubcontractKind))}
                      >
                        {SUBCONTRACT_KIND_OPTIONS.map((o) => (
                          <option key={o.value} value={o.value} disabled={o.value === "firm" && !firmSupported && row.kind !== "firm"}>
                            {o.label}{o.value === "firm" && !firmSupported ? "（資料庫未更新）" : ""}
                          </option>
                        ))}
                      </select>
                    </td>
                    {isFirmKind(row.kind) ? (
                      <>
                        <td className="py-1.5 pr-2">
                          <input
                            className={`${inputCls} text-right`}
                            type="number"
                            min="0"
                            max="100"
                            step="0.1"
                            aria-label="代扣率%"
                            title={WITHHOLDING_TIP}
                            value={Math.round(row.withholdingRate * 1000) / 10}
                            onChange={(e) => patchSub(idx, { withholdingRate: (Number(e.target.value) || 0) / 100 })}
                          />
                          <span className="mt-0.5 block text-[11px] text-gray-400">代扣率%</span>
                        </td>
                        <td className="py-1.5 pr-2">
                          <input
                            className={inputCls}
                            type="date"
                            aria-label="代扣日期"
                            value={row.withholdingDate ?? ""}
                            disabled={!firmSupported}
                            onChange={(e) => patchSub(idx, { withholdingDate: e.target.value || null })}
                          />
                          <span className="mt-0.5 block text-[11px] text-gray-400">代扣日期</span>
                        </td>
                        <td className="py-1.5 pr-2">
                          <MoneyInput
                            className={`${inputCls} text-right`}
                            aria-label="起扣門檻"
                            title={THRESHOLD_TIP}
                            value={row.withholdingThreshold}
                            onValueChange={(v) => patchSub(idx, { withholdingThreshold: Number(v) || 0 })}
                          />
                        </td>
                      </>
                    ) : (
                      <>
                        <td className="py-1.5 pr-2">
                          <input
                            className={inputCls}
                            maxLength={40}
                            aria-label="發票號碼"
                            placeholder="例：AB12345678"
                            value={row.invoiceNo ?? ""}
                            disabled={!firmSupported}
                            onChange={(e) => patchSub(idx, { invoiceNo: e.target.value })}
                          />
                          <span className="mt-0.5 block text-[11px] text-gray-400">發票號碼</span>
                        </td>
                        <td className="py-1.5 pr-2">
                          <input
                            className={inputCls}
                            type="date"
                            aria-label="發票日期"
                            value={row.invoiceDate ?? ""}
                            disabled={!firmSupported}
                            onChange={(e) => patchSub(idx, { invoiceDate: e.target.value || null })}
                          />
                          <span className="mt-0.5 block text-[11px] text-gray-400">發票日期</span>
                        </td>
                        <td className="py-1.5 pr-2 text-right text-gray-300">—</td>
                      </>
                    )}
                    <td className="py-1.5 pr-2 text-right whitespace-nowrap print:hidden">
                      {row.id ? (
                        <button type="button" className="mr-2 text-xs text-gray-500 hover:underline" onClick={() => toggleExpand(row.id as string)}>
                          {expandedSub === row.id ? "收合期款" : "期款"}
                        </button>
                      ) : (
                        <span className="mr-2 text-xs text-gray-300" title="存檔後才能編輯期款">期款</span>
                      )}
                      {row.summary?.paidPercent != null && (
                        <span
                          className="mr-2 text-xs text-gray-600"
                          title={`已付 ${fmtMoney(row.summary.paidGross ?? 0)}、剩餘 ${fmtMoney(row.summary.remainingAmount ?? 0)}（含代扣）`}
                        >
                          已付 {row.summary.paidPercent}%／剩 {row.summary.remainingPercent}%
                        </span>
                      )}
                      {projectLocked ? null : row.id && row.vendorId && canManageBound !== true ? (
                        // S2 擴大（2026-11-17）：已綁定名冊廠商的副委託，刪除只限老闆／平台管理員；權限載入中（null）先停用但不提示。
                        <span className="cursor-not-allowed text-xs text-gray-300" title={canManageBound === false ? BOUND_SUBCONTRACT_LOCKED_NOTE : undefined}>移除</span>
                      ) : (
                        <button type="button" className="text-xs text-gray-400 hover:text-red-600" onClick={() => removeSubRow(idx)}>移除</button>
                      )}
                    </td>
                  </tr>
                  <SubcontractHintRow row={row} payments={row.id ? paymentsDraft[row.id] : undefined} onClearRate={() => patchSub(idx, { withholdingRate: 0 })} />
                  {row.id && expandedSub === row.id && (
                    <tr className="border-b bg-gray-50/60 last:border-0">
                      <td colSpan={8} className="p-3">
                        <StickyTableScroll>
                          <table className="w-full text-xs">
                            <thead>
                              <tr className="border-b text-left text-gray-500">
                                <th className="py-1 pr-2">期別</th>
                                <th className="py-1 pr-2">%</th>
                                <th className="py-1 pr-2 text-right">金額</th>
                                <th className="py-1 pr-2">應付時機</th>
                                <th className="py-1 pr-2" title="沒驗收確認就不能放款（M5）">驗收</th>
                                <th className="py-1 pr-2">匯款單</th>
                                <th className="py-1 pr-2">放款日</th>
                                <th className="py-1 pr-2 text-right">實付</th>
                                <th className="py-1 pr-2 text-right">代扣</th>
                                <th className="py-1 pr-2">放款公司</th>
                                <th className="py-1 pr-2">收據抬頭</th>
                                <th className="py-1 pr-2">收據編號</th>
                                <th className="py-1 pr-2"></th>
                              </tr>
                            </thead>
                            <tbody>
                              {(paymentsDraft[row.id] ?? []).map((p, pIdx) => {
                                const orig = (originalPayments[row.id as string] ?? []).find((o) => o.installmentNo === p.installmentNo);
                                const originallyPaid = !!orig?.paidOn;
                                return (
                                  <tr key={p.id ?? `new-${pIdx}`} className="border-b last:border-0">
                                    <td className="py-1 pr-2">
                                      <input className="w-12 rounded border border-gray-300 px-1 py-0.5" type="number" min="1" value={p.installmentNo} disabled={originallyPaid} onChange={(e) => patchPayment(row.id as string, pIdx, { installmentNo: Number(e.target.value) })} />
                                    </td>
                                    <td className="py-1 pr-2">
                                      <input className="w-16 rounded border border-gray-300 px-1 py-0.5" type="number" step="0.01" min="0" max="100" value={p.percentage ?? ""} disabled={originallyPaid} onChange={(e) => patchPayment(row.id as string, pIdx, { percentage: e.target.value === "" ? null : Number(e.target.value) })} />
                                    </td>
                                    <td className="py-1 pr-2 text-right text-gray-600">{fmtMoney(p.effectiveAmount ?? p.amount ?? null)}</td>
                                    <td className="py-1 pr-2">
                                      <input className="w-24 rounded border border-gray-300 px-1 py-0.5" value={p.dueWhen ?? ""} onChange={(e) => patchPayment(row.id as string, pIdx, { dueWhen: e.target.value })} />
                                    </td>
                                    <td className="py-1 pr-2">
                                      {(p.acceptedOn ?? null) ? (
                                        <span className="rounded bg-emerald-50 px-1.5 py-0.5 text-emerald-700" title="已驗收確認">
                                          {(p.acceptedOn ?? null)}
                                        </span>
                                      ) : p.id ? (
                                        <button
                                          type="button"
                                          className="rounded border border-amber-300 px-1.5 py-0.5 text-amber-700 hover:bg-amber-50 disabled:opacity-50"
                                          disabled={acceptingKey === `${row.id}:${p.installmentNo}`}
                                          onClick={() => void acceptPayment(row.id as string, p)}
                                        >
                                          {acceptingKey === `${row.id}:${p.installmentNo}` ? "處理中…" : "驗收確認"}
                                        </button>
                                      ) : (
                                        <span className="text-gray-300" title="存檔後才能驗收">—</span>
                                      )}
                                    </td>
                                    <td className="py-1 pr-2">
                                      {p.disbursementNo ? (
                                        <Link href={`/admin/disbursements/${p.disbursementId}`} className="hover:underline" style={{ color: "var(--brand)" }}>
                                          {p.disbursementNo}
                                        </Link>
                                      ) : originallyPaid ? (
                                        <span className="whitespace-nowrap text-amber-700" title="直接在這裡填了放款日，沒有放款單；放款頁的本月／本年放款不含這筆，會另外提示。">只登記在專案頁</span>
                                      ) : canOpenDisbursement && p.id && !p.paidOn && (p.effectiveAmount ?? p.amount ?? 0) > 0 ? (
                                        <Link href={openDisbursementHref(p.id)} target="_blank" className="whitespace-nowrap hover:underline" style={{ color: "var(--brand)" }}>開放款單</Link>
                                      ) : (
                                        <span className="text-gray-300">—</span>
                                      )}
                                    </td>
                                    <td className="py-1 pr-2">
                                      {p.disbursementId ? (
                                        <span className="rounded bg-gray-100 px-1.5 py-0.5 text-gray-500">{p.paidOn ?? "—"}</span>
                                      ) : (
                                        <input className="rounded border border-gray-300 px-1 py-0.5" type="date" value={p.paidOn ?? ""} onChange={(e) => patchPayment(row.id as string, pIdx, { paidOn: e.target.value || null })} />
                                      )}
                                    </td>
                                    <td className="py-1 pr-2">
                                      {p.disbursementId ? (
                                        <span className="rounded bg-gray-100 px-1.5 py-0.5 text-gray-500">{fmtMoney(p.paidAmount ?? null)}</span>
                                      ) : (
                                        <MoneyInput className="w-20 rounded border border-gray-300 px-1 py-0.5 text-right" value={p.paidAmount ?? ""} placeholder={fmtMoney(p.netAmount ?? null)} onValueChange={(v) => patchPayment(row.id as string, pIdx, { paidAmount: v === "" ? null : Number(v) })} />
                                      )}
                                    </td>
                                    <td className="py-1 pr-2 text-right text-gray-500">{fmtMoney(p.withheldAmount ?? null)}</td>
                                    <td className="py-1 pr-2">
                                      {p.disbursementId ? (
                                        <span className="rounded bg-gray-100 px-1.5 py-0.5 text-gray-500">{companies.find((c) => c.id === p.payingCompanyId)?.name ?? "—"}</span>
                                      ) : (
                                        <SearchableSelect options={companySearchOptions(companies, p.payingCompanyId)} value={p.payingCompanyId ?? ""} onChange={(id) => patchPayment(row.id as string, pIdx, { payingCompanyId: id || null })} placeholder="輸入公司搜尋" emptyLabel="—" ariaLabel="付款公司" inputClassName="rounded border border-gray-300 px-1 py-0.5" />
                                      )}
                                    </td>
                                    <td className="py-1 pr-2">
                                      {p.disbursementId ? (
                                        <span className="rounded bg-gray-100 px-1.5 py-0.5 text-gray-500">{companies.find((c) => c.id === p.receiptIssuerCompanyId)?.name ?? "—"}</span>
                                      ) : (
                                        <SearchableSelect options={companySearchOptions(companies, p.receiptIssuerCompanyId)} value={p.receiptIssuerCompanyId ?? ""} onChange={(id) => patchPayment(row.id as string, pIdx, { receiptIssuerCompanyId: id || null })} placeholder="輸入公司搜尋" emptyLabel="—" ariaLabel="收據抬頭" inputClassName="rounded border border-gray-300 px-1 py-0.5" />
                                      )}
                                    </td>
                                    <td className="py-1 pr-2">
                                      <input className="w-20 rounded border border-gray-300 px-1 py-0.5" value={p.receiptRef ?? ""} onChange={(e) => patchPayment(row.id as string, pIdx, { receiptRef: e.target.value })} />
                                    </td>
                                    <td className="py-1 pr-2">
                                      {p.id ? (
                                        <span className="text-gray-300" title="已存在的期款列不能移除；要拿掉請把百分比改成 0">—</span>
                                      ) : (
                                        <button type="button" className="text-red-500 hover:underline" onClick={() => removePaymentRow(row.id as string, pIdx)}>移除</button>
                                      )}
                                    </td>
                                  </tr>
                                );
                              })}
                            </tbody>
                          </table>
                        </StickyTableScroll>
                        <div className="mt-2 flex items-center gap-3">
                          <Button type="button" variant="secondary" className="md:min-h-10" onClick={() => addPaymentRow(row.id as string)}>＋ 新增一期</Button>
                          <PrimaryButton type="button" onClick={() => saveSubcontractPayments(row.id as string)} disabled={savingPayments === row.id}>
                            {savingPayments === row.id ? "儲存中…" : "儲存期款"}
                          </PrimaryButton>
                        </div>
                      </td>
                    </tr>
                  )}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div className="mt-4 flex items-center gap-3">
        <PrimaryButton onClick={saveSubcontracts} disabled={savingSubs}>{savingSubs ? "儲存中…" : "儲存副委託"}</PrimaryButton>
        {subsSavedAt && <span className="text-sm text-green-700">已儲存</span>}
      </div>
      <ErrorText>{error}</ErrorText>
    </Card>
  );
}

/**
 * 每列下方的提醒（不擋存）：
 * - 事務所：任一期 > 20,000（無期款用合約總額估算）且代扣率 0 → 黃色「請確認是否需代扣 10%」；任一期 ≥ 20,000 → 提醒二代健保補充保費 2.11%。
 * - 其他類型但仍存著代扣率（舊資料預設 10%）：期款仍會依它代扣，提示一下並給「改為不代扣」。
 */
function SubcontractHintRow({ row, payments, onClearRate }: { row: SubRow; payments?: SubcontractPayment[]; onClearRate: () => void }) {
  const hints = withholdingHints({ ...row, payments: payments ?? row.payments });
  const legacyRate = !isFirmKind(row.kind) && (Number(row.withholdingRate) || 0) > 0;
  if (!hints.confirmWithholding && !hints.supplementaryPremium && !legacyRate) return null;
  return (
    <tr className="border-b last:border-0" data-testid="subcontract-hint-row">
      <td colSpan={8} className="pb-2 pr-2">
        <div className="flex flex-wrap gap-2 text-xs">
          {hints.confirmWithholding && (
            <span className="rounded border border-amber-300 bg-amber-50 px-2 py-0.5 text-amber-800" data-testid="hint-confirm-withholding">
              {hints.estimated ? "依合約總額估算，實際逐期判斷：" : ""}單期金額超過 20,000，請確認是否需代扣 10%
            </span>
          )}
          {hints.supplementaryPremium && (
            <span className="rounded border border-amber-200 bg-amber-50/60 px-2 py-0.5 text-amber-700" data-testid="hint-supplementary-premium">
              {hints.estimated ? "依合約總額估算，實際逐期判斷：" : ""}單期金額達 20,000 以上，另需代扣二代健保補充保費 2.11%
            </span>
          )}
          {legacyRate && (
            <span className="text-gray-500" data-testid="hint-legacy-rate">
              此列沿用舊設定代扣 {Math.round(row.withholdingRate * 1000) / 10}%（期款仍會代扣）。
              <button type="button" className="ml-1 underline hover:text-gray-700 print:hidden" onClick={onClearRate}>改為不代扣</button>
            </span>
          )}
        </div>
      </td>
    </tr>
  );
}
