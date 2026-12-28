"use client";

import { apiErrorMessage } from "@/lib/api-client";
import { projectOptionsOf, vendorOptionsOf } from "@/lib/entity-options";
import { SearchableSelect } from "@/components/SearchableSelect";
import { PayeeAccountInfo } from "@/components/PayeeAccountInfo";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { formatMoney3 as fmtMoney } from "@/lib/money";
import Link from "next/link";
import { Card, Empty, ErrorText, PrimaryButton, inputCls, labelCls } from "@/components/admin-ui";
import { vendorOptionLabel, type Vendor } from "@/lib/company-api";
import type { Company } from "@/lib/projects-ext-api";
import type { ProjectOption } from "@/components/DisbursementForm";
import {
  exportDisbursementsXlsx,
  humanizeDisbursementError,
  DISBURSEMENT_LIST_LIMIT,
  listDisbursements,
  listManualPaidPayments,
  submitDisbursement,
  DISBURSEMENT_STATUS_LABELS,
  DISBURSEMENT_STATUS_TONE,
  type Disbursement,
  type DisbursementStatus,
  type ManualPaidPayment,
  payeeSimilarWarningText,
} from "@/lib/disbursements-api";
import { buildRemittanceText, copyText } from "@/lib/remittance";
import { DISBURSEMENT_STATUS_HINTS } from "@/lib/billing-disbursement";
import { visibleColumns } from "@/lib/visible-columns";
import { CollapsibleFilters } from "@/components/CollapsibleFilters";
import { StickyTableScroll } from "@/components/StickyTableScroll";
import { setCompanyScope, useCompanyScope } from "@/lib/company-scope";
import { ListCount, ListCountFooter } from "@/components/ListCount";
import { appliedFilters } from "@/lib/filter-panel";

/** 分攤專案（去重、頓號串）；沒有分攤回空字串（格子留白）。 */
function allocationProjectsText(d: Disbursement): string {
  return Array.from(new Set(d.allocations.map((a) => a.projectCode ?? a.projectName ?? a.projectId))).join("、");
}

/**
 * 「請款與放款」頁的「放款紀錄」子檢視（原放款頁「匯款紀錄」tab，原樣搬過來）：
 * 篩選（起迄／廠商／專案／付款公司／狀態／關鍵字）＋匯出 xlsx＋「已付但無匯款單」補單清單＋新增匯款；
 * 每列狀態 pill、複製帳號（M15）、草稿送簽（M4）。
 */
export default function RecordsView({
  vendors,
  companies,
  projects,
  reloadKey,
  base,
  onChanged,
  onCreateBlank,
}: {
  vendors: Vendor[];
  companies: Company[];
  projects: ProjectOption[];
  /** 頁面層建單／批次放款後遞增，讓這裡重抓。 */
  reloadKey: number;
  /** 頁面層已經抓好的「沒有任何篩選」的紀錄：這裡沒篩選時直接用，不再抓一次同樣的資料。 */
  base: { records: Disbursement[]; total: number; loading: boolean; stale: boolean };
  /** 送簽之後：整頁重抓（上方的待核准張數也會跟上）。 */
  onChanged: () => Promise<void>;
  onCreateBlank: () => void;
}) {
  const [ownRecords, setRecords] = useState<Disbursement[]>([]);
  const [manualPaid, setManualPaid] = useState<ManualPaidPayment[]>([]);
  const [showManualPaid, setShowManualPaid] = useState(false);
  /** 有資料才顯示（lib/visible-columns）：付款公司／收據編號／分攤專案整批空 → 整欄隱藏，部分空 → 留白。 */
  const showManual = useMemo(
    () => visibleColumns(manualPaid, { company: (r) => r.payingCompanyName, receipt: (r) => r.receiptRef }),
    [manualPaid],
  );
  const [ownLoading, setLoading] = useState(false);
  /** API 回傳的總筆數（totals.count）：筆數列用這個，不要只數當前頁。 */
  const [ownTotal, setRecordsTotal] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [fFrom, setFFrom] = useState("");
  const [fTo, setFTo] = useState("");
  const [fVendorId, setFVendorId] = useState("");
  const [fProjectId, setFProjectId] = useState("");
  // 付款公司跟左下角的公司切換是同一個篩選。
  const fCompanyId = useCompanyScope().companyId ?? "";
  const setFCompanyId = (id: string) => setCompanyScope(id || null);
  const [fStatus, setFStatus] = useState<DisbursementStatus | "">("");
  const [fQ, setFQ] = useState("");

  /** 剛按過「複製帳號」的那一列（2 秒內顯示「已複製」）。 */
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [submittingId, setSubmittingId] = useState<string | null>(null);
  const [submitMsg, setSubmitMsg] = useState<string | null>(null);

  /** 沒有任何篩選、也沒選公司：跟頁面層抓的是同一份。 */
  const useBase = !showManualPaid && !fFrom && !fTo && !fVendorId && !fProjectId && !fCompanyId && !fStatus && !fQ;
  const records = useBase ? base.records : ownRecords;
  const recordsTotal = useBase ? base.total : ownTotal;
  const loading = useBase ? base.loading : ownLoading;
  const showRecords = useMemo(
    () => visibleColumns(records, { company: (d) => d.payingCompanyName, projects: allocationProjectsText }),
    [records],
  );

  /** 換公司／篩選很快時，慢回來的舊回應不能蓋掉新的。 */
  const reqSeq = useRef(0);
  const load = useCallback(async () => {
    const seq = ++reqSeq.current;
    void reloadKey; // 外部要求重抓（建單／批次放款之後）：值變了 load 就會換新、effect 重跑
    setError(null);
    if (useBase) return;
    setLoading(true);
    const filters = {
      from: fFrom || undefined,
      to: fTo || undefined,
      vendorId: fVendorId || undefined,
      projectId: fProjectId || undefined,
      companyId: fCompanyId || undefined,
      q: fQ || undefined,
    };
    try {
      if (showManualPaid) {
        const r = await listManualPaidPayments(filters);
        if (seq === reqSeq.current) setManualPaid(r.items);
      } else {
        const r = await listDisbursements({ ...filters, status: fStatus || undefined });
        if (seq === reqSeq.current) {
          setRecords(r.disbursements);
          setRecordsTotal(r.totals.count);
        }
      }
    } catch (err) {
      if (seq === reqSeq.current) setError(apiErrorMessage(err, "載入失敗"));
    } finally {
      if (seq === reqSeq.current) setLoading(false);
    }
  }, [showManualPaid, fFrom, fTo, fVendorId, fProjectId, fCompanyId, fStatus, fQ, reloadKey, useBase]);

  useEffect(() => {
    void load();
  }, [load]);

  /** M15：不用點進明細頁，列表直接把戶名／銀行／帳號／金額複製走。 */
  async function handleCopyAccount(d: Disbursement) {
    await copyText(
      buildRemittanceText({
        payeeName: d.payeeName,
        payeeBankName: d.payeeBankName,
        payeeBankCode: d.payeeBankCode,
        payeeBankAccount: d.payeeBankAccount,
        payeeBankAccountNumber: d.payeeBankAccountNumber,
        payeeAccountHolder: d.payeeAccountHolder,
        amount: d.amount,
      }),
    );
    setCopiedId(d.id);
    setTimeout(() => setCopiedId((cur) => (cur === d.id ? null : cur)), 2000);
  }

  /** M4：草稿送簽（承辦 → 主管 → 會計 → 老闆）。 */
  async function handleSubmit(d: Disbursement) {
    setSubmittingId(d.id);
    setError(null);
    setSubmitMsg(null);
    try {
      const res = await submitDisbursement(d.id);
      const first = res.steps[0];
      setSubmitMsg(`${d.disbursementNo} 已送簽：第 1 關 ${first?.candidateNames.join("、") || "簽核人"}（共 ${res.steps.length} 關）`);
      await onChanged();
    } catch (err) {
      setError(humanizeDisbursementError(err, "送簽失敗"));
    } finally {
      setSubmittingId(null);
    }
  }

  async function handleExport() {
    try {
      // 匯出跟列表共用同一組篩選參數，匯出列數才會等於畫面上看到的列數。
      await exportDisbursementsXlsx({
        from: fFrom || undefined,
        to: fTo || undefined,
        vendorId: fVendorId || undefined,
        projectId: fProjectId || undefined,
        companyId: fCompanyId || undefined,
        status: fStatus || undefined,
        q: fQ || undefined,
      });
    } catch (err) {
      setError(apiErrorMessage(err, "匯出失敗"));
    }
  }

  /** 折疊列上的「已套用條件」（components/CollapsibleFilters）；「已付但無匯款單」清單不吃狀態條件，所以那時不算。 */
  const appliedTexts = useMemo(() => {
    const vendor = vendors.find((v) => v.id === fVendorId);
    const project = projects.find((p) => p.id === fProjectId);
    return appliedFilters([
      ["起", fFrom],
      ["迄", fTo],
      ["廠商", fVendorId ? (vendor ? vendorOptionLabel(vendor) : "已選") : ""],
      ["專案", fProjectId ? (project ? `${project.code ? `${project.code} ` : ""}${project.name}` : "已選") : ""],
      ["狀態", !showManualPaid && fStatus ? DISBURSEMENT_STATUS_LABELS[fStatus] : ""],
      ["關鍵字", fQ],
    ]);
  }, [fFrom, fProjectId, fQ, fStatus, fTo, fVendorId, projects, showManualPaid, vendors]);

  function clearFilters() {
    setFFrom("");
    setFTo("");
    setFVendorId("");
    setFProjectId("");
    setFStatus("");
    setFQ("");
  }

  return (
    <>
      <Card>
        <CollapsibleFilters pageKey="disbursement-records" applied={appliedTexts} onClear={clearFilters}>
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-7">
          <div>
            <label className={labelCls}>起</label>
            <input className={inputCls} type="date" value={fFrom} onChange={(e) => setFFrom(e.target.value)} />
          </div>
          <div>
            <label className={labelCls}>迄</label>
            <input className={inputCls} type="date" value={fTo} onChange={(e) => setFTo(e.target.value)} />
          </div>
          <div>
            <label className={labelCls}>廠商</label>
            <SearchableSelect options={vendorOptionsOf(vendors)} value={fVendorId} onChange={setFVendorId} placeholder="輸入廠商簡稱／名稱搜尋" emptyLabel="全部" ariaLabel="廠商" />
          </div>
          <div>
            <label className={labelCls}>專案</label>
            <SearchableSelect options={projectOptionsOf(projects)} value={fProjectId} onChange={setFProjectId} placeholder="輸入專案編號／名稱搜尋" emptyLabel="全部" ariaLabel="專案" />
          </div>
          <div>
            <label className={labelCls}>付款公司</label>
            <SearchableSelect options={companies.map((c) => ({ id: c.id, label: c.name, searchText: c.name }))} value={fCompanyId} onChange={setFCompanyId} placeholder="輸入公司名稱搜尋" emptyLabel="全集團" ariaLabel="付款公司" />
          </div>
          <div>
            <label className={labelCls}>狀態</label>
            <select className={inputCls} value={fStatus} onChange={(e) => setFStatus(e.target.value as DisbursementStatus | "")} disabled={showManualPaid}>
              <option value="">全部</option>
              {(Object.keys(DISBURSEMENT_STATUS_LABELS) as DisbursementStatus[]).map((s) => (
                <option key={s} value={s}>{DISBURSEMENT_STATUS_LABELS[s]}</option>
              ))}
            </select>
          </div>
          <div>
            <label className={labelCls}>關鍵字</label>
            <input className={inputCls} value={fQ} onChange={(e) => setFQ(e.target.value)} placeholder="單號／收款方／用途" />
          </div>
        </div>
        </CollapsibleFilters>
        <div className="mt-3 flex flex-wrap items-center gap-3">
          <label className="flex items-center gap-1.5 text-sm text-gray-600">
            <input type="checkbox" checked={showManualPaid} onChange={(e) => setShowManualPaid(e.target.checked)} />
            只看「已付但無匯款單」
          </label>
          {showManualPaid ? (
            <span className="text-xs text-gray-400">「已付但無匯款單」清單目前無法匯出，請切回一般清單。</span>
          ) : (
            <button type="button" onClick={() => void handleExport()} className="rounded-md border border-gray-300 px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-50">
              匯出 xlsx
            </button>
          )}
          <div className="grow" />
          <PrimaryButton onClick={onCreateBlank}>＋ 新增匯款</PrimaryButton>
        </div>
        <ErrorText>{error}</ErrorText>
        {submitMsg && <p className="mt-2 rounded-md bg-emerald-50 px-3 py-2 text-sm text-emerald-700">{submitMsg}</p>}
      </Card>

      <Card>
        {!loading && (
          <ListCount
            total={showManualPaid ? manualPaid.length : (recordsTotal ?? records.length)}
            shown={showManualPaid ? manualPaid.length : records.length}
          />
        )}
        {!loading && !showManualPaid && records.length >= DISBURSEMENT_LIST_LIMIT && (
          <p role="note" className="mb-3 rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-800">僅列最近 1000 筆，請用日期篩選</p>
        )}
        {loading ? (
          <Empty>載入中…</Empty>
        ) : showManualPaid ? (
          manualPaid.length === 0 ? (
            <Empty>沒有「已付但無匯款單」的期款</Empty>
          ) : (
            <StickyTableScroll label="已付但無匯款單">
              {/* 業主 2026-12-28：資料攤開不要左右捲——名稱可換行，日期與金額不換行。 */}
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b text-left text-xs text-gray-500">
                    <th className="py-2 pr-2">專案</th>
                    <th className="whitespace-nowrap py-2 pr-2">期別</th>
                    <th className="py-2 pr-2">廠商</th>
                    <th className="whitespace-nowrap py-2 pr-2">放款日</th>
                    <th className="whitespace-nowrap py-2 pr-2 text-right">實付</th>
                    <th className="whitespace-nowrap py-2 pr-2 text-right">代扣</th>
                    {showManual.company && <th className="py-2 pr-2">付款公司</th>}
                    {showManual.receipt && <th className="py-2 pr-2">收據編號</th>}
                  </tr>
                </thead>
                <tbody>
                  {manualPaid.map((r) => (
                    <tr key={r.subcontractPaymentId} className="border-b last:border-0">
                      <td className="py-1.5 pr-2">
                        <Link href={`/admin/projects/${r.projectId}`} className="hover:underline" style={{ color: "var(--brand)" }}>
                          {r.projectCode ? `${r.projectCode} ` : ""}{r.projectName}
                        </Link>
                      </td>
                      <td className="whitespace-nowrap py-1.5 pr-2 text-gray-600">第 {r.installmentNo} 期</td>
                      <td className="py-1.5 pr-2 text-gray-600">{r.vendorName ?? "—"}</td>
                      <td className="whitespace-nowrap py-1.5 pr-2 text-gray-500">{r.paidOn ?? "—"}</td>
                      <td className="whitespace-nowrap py-1.5 pr-2 text-right text-gray-700">{fmtMoney(r.paidAmount)}</td>
                      <td className="whitespace-nowrap py-1.5 pr-2 text-right text-gray-500">{fmtMoney(r.withheldAmount)}</td>
                      {showManual.company && <td className="py-1.5 pr-2 text-gray-500">{r.payingCompanyName ?? ""}</td>}
                      {showManual.receipt && <td className="py-1.5 pr-2 text-gray-500">{r.receiptRef ?? ""}</td>}
                    </tr>
                  ))}
                </tbody>
              </table>
            </StickyTableScroll>
          )
        ) : records.length === 0 ? (
          <Empty>沒有符合條件的匯款紀錄</Empty>
        ) : (
          <StickyTableScroll label="放款紀錄">
            {/* 業主 2026-12-28：資料攤開不要左右捲——收款方、付款公司、分攤專案可換行，單號／日期／金額／狀態不換行。 */}
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b text-left text-xs text-gray-500">
                  <th className="py-2 pr-2">單號</th>
                  <th className="whitespace-nowrap py-2 pr-2" title="標記已匯款時填的放款日；還沒付的單是 —">放款日</th>
                  <th className="py-2 pr-2">收款方</th>
                  {showRecords.company && <th className="py-2 pr-2">付款公司</th>}
                  <th className="whitespace-nowrap py-2 pr-2 text-right">實付</th>
                  <th className="whitespace-nowrap py-2 pr-2 text-right">代扣</th>
                  {showRecords.projects && <th className="py-2 pr-2">分攤專案</th>}
                  <th className="whitespace-nowrap py-2 pr-2 text-center" title="✓＝已取得發票／收據">發票</th>
                  <th className="py-2 pr-2">狀態</th>
                  <th className="py-2 pr-2"></th>
                </tr>
              </thead>
              <tbody>
                {records.map((d) => (
                  <tr key={d.id} className="border-b last:border-0">
                    <td className="whitespace-nowrap py-1.5 pr-2 font-mono text-xs">
                      <Link href={`/admin/disbursements/${d.id}`} className="hover:underline" style={{ color: "var(--brand)" }}>
                        {d.disbursementNo}
                      </Link>
                    </td>
                    <td className="whitespace-nowrap py-1.5 pr-2 text-gray-500">{d.paidOn ?? "—"}</td>
                    <td className="py-1.5 pr-2 text-gray-800">
                      {d.payeeName}
                      {/* 第十輪：收款名稱與名冊廠商相近（或無法確認比對）→ 放款紀錄頁也紅框，複製帳號前看得到。 */}
                      {d.payeeSimilarWarning && (
                        <p role="alert" className="mt-1 whitespace-normal rounded-md border border-red-200 bg-red-50 px-2 py-1 text-xs font-medium text-red-700">
                          ⚠ {payeeSimilarWarningText(d.payeeSimilarWarning)}
                        </p>
                      )}
                      {/* 2026-11-17：收款帳戶末 4 碼、來源與名冊近期變更警示（「複製帳號」仍是完整帳號，財務專用）。 */}
                      <PayeeAccountInfo d={d} className="mt-1 whitespace-normal" />
                    </td>
                    {showRecords.company && <td className="py-1.5 pr-2 text-gray-600">{d.payingCompanyName ?? ""}</td>}
                    <td className="whitespace-nowrap py-1.5 pr-2 text-right text-gray-700">{fmtMoney(d.amount)}</td>
                    <td className="whitespace-nowrap py-1.5 pr-2 text-right text-gray-500">{fmtMoney(d.withheldAmount)}</td>
                    {showRecords.projects && (
                      <td className="py-1.5 pr-2 text-gray-500">{allocationProjectsText(d)}</td>
                    )}
                    <td className="py-1.5 pr-2 text-center">{d.hasInvoice ? "✓" : "—"}</td>
                    <td className="whitespace-nowrap py-1.5 pr-2">
                      <span className={`cursor-help rounded-full bg-gray-50 px-2 py-0.5 text-xs ${DISBURSEMENT_STATUS_TONE[d.status]}`} title={DISBURSEMENT_STATUS_HINTS[d.status]}>
                        {DISBURSEMENT_STATUS_LABELS[d.status]}
                        {d.status === "pending_approval" && d.currentStep ? ` · 第 ${d.currentStep} 關` : ""}
                      </span>
                    </td>
                    <td className="py-1.5 pr-2">
                      <button
                        type="button"
                        onClick={() => void handleCopyAccount(d)}
                        className="whitespace-nowrap text-xs text-gray-600 hover:underline"
                        title="複製戶名／銀行／帳號／金額，貼進網銀"
                      >
                        {copiedId === d.id ? "已複製" : "複製帳號"}
                      </button>
                      {d.payeeSimilarWarning && (
                        <span
                          className="ml-1 rounded border border-red-300 bg-red-50 px-1 text-xs font-medium text-red-700"
                          title={payeeSimilarWarningText(d.payeeSimilarWarning)}
                        >
                          ⚠ {d.payeeSimilarWarning.unknown ? "無法確認收款對象" : "名稱相近，請核對收款對象"}
                        </span>
                      )}
                      {d.status === "draft" && (
                        <button
                          type="button"
                          onClick={() => void handleSubmit(d)}
                          disabled={submittingId === d.id || base.stale}
                          className="ml-2 whitespace-nowrap text-xs font-medium disabled:opacity-50"
                          style={{ color: "var(--brand)" }}
                        >
                          {submittingId === d.id ? "送簽中…" : "送簽"}
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </StickyTableScroll>
        )}
        {!loading && (
          <ListCountFooter
            total={showManualPaid ? manualPaid.length : (recordsTotal ?? records.length)}
            shown={showManualPaid ? manualPaid.length : records.length}
          />
        )}
      </Card>
    </>
  );
}
