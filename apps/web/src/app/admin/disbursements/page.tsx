"use client";

import { apiErrorMessage } from "@/lib/api-client";
import { withSimilarNameConfirm } from "@/lib/vendor-name-binding";
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { formatMoney3 as fmtMoney } from "@/lib/money";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Card, Empty, ErrorText, inputCls } from "@/components/admin-ui";
import { listVendors, type Vendor } from "@/lib/company-api";
import { defaultActiveCompanyId, isCompanyActive } from "@/lib/company-options";
import { belongsToCompany, currentCompanyId, useCompanyScope, useOnCompanyChange } from "@/lib/company-scope";
import { suggestPayingCompany, suggestReceiptIssuer, summarizeManualPaid, type ManualPaidTotals } from "@/lib/disbursement-autofill";
import { getReceivables, listCompanies, type Company, type ReceivablesResponse } from "@/lib/projects-ext-api";
import { listProjects } from "@/lib/projects-api";
import DisbursementForm, { allocRowFromPayable, type DisbursementFormInitial, type ProjectOption } from "@/components/DisbursementForm";
import {
  approveDisbursement,
  createDisbursement,
  getDisbursementSummary,
  getPayables,
  humanizeDisbursementError,
  listDisbursements,
  listManualPaidPayments,
  DISBURSEMENT_METHOD_LABELS,
  type Disbursement,
  type DisbursementInput,
  type DisbursementSummary,
  type Payable,
} from "@/lib/disbursements-api";
import {
  buildLedger,
  parseBillingDisbursementView,
  type BillingDisbursementView,
} from "@/lib/billing-disbursement";
import { getMeCached } from "@/lib/ess-state";
import { fetchPage, peekPage } from "@/lib/page-cache";
import type { ApiError } from "@/lib/api-client";
import LedgerView from "./_views/LedgerView";
import ReceivablesView from "./_views/ReceivablesView";
import PayablesView, { type PayableGroupView } from "./_views/PayablesView";
import RecordsView from "./_views/RecordsView";

/** 各檢視在頁內的小標（子分頁列的名稱見 lib/admin-nav.ts 的 billing／payout）。 */
const VIEW_HEADINGS: Record<BillingDisbursementView, string> = {
  ledger: "客戶請款 × 廠商付款對照",
  receivables: "應收催收",
  payables: "應付建單",
  records: "放款紀錄",
};

/**
 * 2026-12-28 會計選單合併：這一頁的四個檢視分屬左選單「請款」（ledger／receivables）與「放款」（payables／records），
 * 由 AdminShell 的子分頁列切換（網址不變，仍是 ?view=）。以下是原說明。
 *
 * 請款與放款（2026-10-27 業主：「把請款與未收款跟放款融合，讓會計一目瞭然請款細節，並且打勾放款」）。
 * 原本兩個分頁——「請款與未收款」（/admin/projects/receivables）與「放款」（本頁）——合成一頁：
 *
 *   頁首統計（一份）：未收合計／逾期／應付未付／可放款／本月放款／本年放款／本年代扣
 *   關鍵字（一份）：對照、應收催收、應付建單共用
 *   子檢視（?view=）：
 *     ledger       請款 × 放款對照（預設）：每個專案客戶請款＋廠商付款，已核准的放款單打勾批次放款
 *     receivables  應收催收（原「請款與未收款」整頁；舊網址轉到這裡）
 *     payables     應付建單（原「應付清單」：勾期款建立放款單）
 *     records      放款紀錄（原「匯款紀錄」：篩選／匯出／已付但無匯款單／新增匯款／送簽）
 *   待簽核、年度總覽仍是子分頁（/admin/disbursements/approvals、/pivot），放款單明細仍在 /admin/disbursements/[id]。
 */
/** 三個檢視共用的基本資料；放款紀錄沒有篩選時也用這裡的 listDisbursements。 */
const fetchBase = (scopeId: string | null) =>
  Promise.all([
    getDisbursementSummary({ companyId: scopeId ?? undefined }),
    listVendors(undefined, { bankVerified: true }),
    listCompanies(),
    listProjects(),
    getPayables(),
    listDisbursements(),
    getReceivables("open", "all", scopeId),
  ]);

function BillingDisbursementsPage() {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const view = parseBillingDisbursementView(searchParams.get("view"));
  const setView = useCallback(
    (next: BillingDisbursementView) => {
      const params = new URLSearchParams(searchParams.toString());
      if (next === "ledger") params.delete("view");
      else params.set("view", next);
      const qs = params.toString();
      router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
    },
    [router, pathname, searchParams],
  );

  const [q, setQ] = useState("");
  const [scope, setScope] = useState<"open" | "all">("open");

  const [summary, setSummary] = useState<DisbursementSummary | null>(null);
  /** 只登記在專案頁（沒有放款單）的已付期款；抓不到就不顯示提示，不影響整頁。 */
  const [manualPaid, setManualPaid] = useState<ManualPaidTotals | null>(null);
  const [vendors, setVendors] = useState<Vendor[]>([]);
  const [companies, setCompanies] = useState<Company[]>([]);
  const [projects, setProjects] = useState<ProjectOption[]>([]);
  const [payables, setPayables] = useState<Payable[]>([]);
  const [acceptanceTracked, setAcceptanceTracked] = useState(false);
  const [today, setToday] = useState("");
  const [disbursements, setDisbursements] = useState<Disbursement[]>([]);
  const [openReceivables, setOpenReceivables] = useState<ReceivablesResponse | null>(null);
  const [allReceivables, setAllReceivables] = useState<ReceivablesResponse | null>(null);
  const [recordsTotal, setRecordsTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  /** 畫面上的金額與狀態還沒跟伺服器對過（先畫了上次的，或沒讀到）：核准、批次放款、建單、送簽一律停用。 */
  const [stale, setStale] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);

  const [formOpen, setFormOpen] = useState(false);
  const [formInitial, setFormInitial] = useState<DisbursementFormInitial | undefined>(undefined);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  /** M5：上一次建單被 409 acceptance_required 擋下 → 表單顯示期別提示與 HR 強制選項。 */
  const [acceptanceBlocked, setAcceptanceBlocked] = useState(false);
  const [isHr, setIsHr] = useState(false);

  // 後台公司切換：請款看專案的公司，放款看付款公司（期款沒填付款公司才看專案）。統計、清單與匯出同一個範圍。
  const company = useCompanyScope();
  const { companyId } = company;
  const baseSeq = useRef(0);
  const loadBase = useCallback(async () => {
    void companyId; // 換公司就重抓
    const scopeId = currentCompanyId();
    const seq = ++baseSeq.current;
    setStale(true);
    setError(null);
    const show = ([s, v, c, p, pay, list, rec]: Awaited<ReturnType<typeof fetchBase>>) => {
      setSummary(s);
      setVendors(v.vendors);
      setCompanies(c.companies);
      setProjects(p.projects.map((x) => ({ id: x.id, code: x.code, name: x.name })));
      setPayables(pay.payables);
      setAcceptanceTracked(pay.acceptanceTracked === true);
      setToday(pay.today);
      setDisbursements(list.disbursements);
      setRecordsTotal(list.totals?.count ?? list.disbursements.length);
      setOpenReceivables(rec);
      setAllReceivables(null);
    };
    // 剛看過同一家公司：先畫上次的，背景更新。
    const key = `/disbursements#base?companyId=${scopeId ?? ""}`;
    const old = peekPage<Awaited<ReturnType<typeof fetchBase>>>(key);
    if (old) show(old);
    setLoading(!old);
    try {
      const manualP = listManualPaidPayments({ companyId: scopeId ?? undefined }).catch(() => null);
      const fresh = await fetchPage(key, () => fetchBase(scopeId));
      if (seq !== baseSeq.current) return;
      show(fresh);
      setStale(false);
      const pay = fresh[4];
      void manualP.then((manual) => seq === baseSeq.current && setManualPaid(manual ? summarizeManualPaid(manual.items, pay.today) : null));
    } catch (err) {
      if (seq === baseSeq.current) setError(apiErrorMessage(err, "載入失敗"));
    } finally {
      if (seq === baseSeq.current) setLoading(false);
    }
  }, [companyId]);

  // 換公司：上一家的數字先清掉，填到一半的放款單收起來，免得存到看錯公司的單。
  useOnCompanyChange(() => {
    setSummary(null);
    setManualPaid(null);
    setOpenReceivables(null);
    setAllReceivables(null);
    setFormOpen(false);
    setFormInitial(undefined);
  });

  useEffect(() => {
    void loadBase();
  }, [loadBase]);

  // 「全部」模式才另抓已收完的請款期別（只抓一次，重新整理時清掉）。
  useEffect(() => {
    if (scope !== "all" || allReceivables) return;
    let active = true;
    void getReceivables("all", "all", companyId)
      .then((res) => active && setAllReceivables(res))
      .catch((err) => active && setError(apiErrorMessage(err, "載入失敗")));
    return () => {
      active = false;
    };
  }, [scope, allReceivables, companyId]);

  const payableInScope = useCallback((p: Payable) => belongsToCompany(company, p.payingCompanyId || p.projectCompanyId), [company]);
  const shownPayables = useMemo(() => payables.filter(payableInScope), [payables, payableInScope]);

  useEffect(() => {
    void (async () => {
      try {
        const me = await getMeCached();
        setIsHr(me.role === "hr_admin" || me.role === "platform_admin");
      } catch {
        /* 取不到就當非 HR，少一個強制放行選項 */
      }
    })();
  }, []);

  const payablesAcceptance = useMemo(
    () => new Map(payables.map((p) => [p.subcontractPaymentId, { acceptedOn: p.acceptedOn, installmentNo: p.installmentNo }])),
    [payables],
  );
  const activeDisbursements = useMemo(
    () => disbursements.filter((d) => d.status === "draft" || d.status === "pending_approval" || d.status === "approved"),
    [disbursements],
  );

  const ledgerReceivables = scope === "all" ? allReceivables : openReceivables;
  const ledger = useMemo(() => {
    const payableById = new Map(payables.map((p) => [p.subcontractPaymentId, p]));
    const payingCompany = new Map(disbursements.map((d) => [d.id, d.payingCompanyId]));
    return buildLedger({
      receivables: ledgerReceivables?.receivables ?? [],
      payables,
      disbursements,
      acceptanceTracked,
      includePaid: scope === "all",
      // 已開放款單的看付款公司，還沒開的看期款；期款與放款單仍用全部資料互相對照，狀態才不會判錯。
      vendorRowFilter: company.companyId
        ? (row) => {
            if (row.disbursement) return belongsToCompany(company, payingCompany.get(row.disbursement.id));
            const p = row.subcontractPaymentId ? payableById.get(row.subcontractPaymentId) : undefined;
            return !!p && payableInScope(p);
          }
        : undefined,
    });
  }, [ledgerReceivables, payables, disbursements, acceptanceTracked, scope, company, payableInScope]);

  /** 可放款＝目前公司（或全集團）「已核准、期款都已驗收」的放款單（不受關鍵字影響）。 */
  const readyToPay = useMemo(() => {
    const ids = new Map<string, number>();
    for (const p of buildLedger({ receivables: [], payables, disbursements: activeDisbursements.filter((d) => belongsToCompany(company, d.payingCompanyId)), acceptanceTracked, includePaid: false })) {
      for (const v of p.vendorRows) if (v.state === "ready_to_pay" && v.disbursement) ids.set(v.disbursement.id, v.disbursement.amount);
    }
    return { count: ids.size, total: [...ids.values()].reduce((s, n) => s + n, 0) };
  }, [payables, activeDisbursements, acceptanceTracked, company]);

  const reloadAll = useCallback(async () => {
    setReloadKey((k) => k + 1);
    await loadBase();
  }, [loadBase]);

  function openCreateFromGroup(group: PayableGroupView, chosen: Payable[]) {
    const vendor = group.vendorId ? vendors.find((v) => v.id === group.vendorId) : undefined;
    setFormInitial({
      // 沒有 vendorId（名冊沒建檔的廠商）就不能存成 payeeKind:'vendor'（後端會回
      // invalid_vendor），改預設「其他」，逼使用者在表單裡自己選一個真廠商或確認用其他收款方。
      payeeKind: group.vendorId ? "vendor" : "other",
      vendorId: group.vendorId,
      // 戶名以名冊現名為準（副委託上的名稱是快照，廠商在名冊改名後會是舊名，後端 payee_name_mismatch 會擋）。
      payeeName: vendor?.name ?? group.vendorName,
      payeeBankName: vendor?.bankName ?? null,
      payeeBankAccount: vendor?.bankAccount ?? null,
      // 銀行代碼一併帶（漏帶會送 null，舊版後端當成與名冊不符 400 payee_bank_mismatch）。
      payeeBankCode: vendor?.bankCode ?? null,
      // 期款填的放款公司 → 專案承接公司 → 預設公司（停用的跳過）；各期不同就留空讓人選。
      payingCompanyId: suggestPayingCompany(chosen, companies).companyId || null,
      receiptIssuerCompanyId: suggestReceiptIssuer(chosen, companies) || null,
      amount: chosen.reduce((s, r) => s + r.netAmount, 0),
      withheldAmount: chosen.reduce((s, r) => s + r.withheldAmount, 0),
      allocations: chosen.map(allocRowFromPayable),
      status: "draft",
    });
    setSaveError(null);
    setAcceptanceBlocked(false);
    setFormOpen(true);
  }

  /** 專案頁「開放款單」帶 ?pay=期款 id 進來：資料載好後直接開好表單（只做一次，網址同時清掉）。 */
  const payParam = searchParams.get("pay");
  useEffect(() => {
    if (!payParam || loading || stale || !summary) return;
    const row = payables.find((p) => p.subcontractPaymentId === payParam);
    const linked = activeDisbursements.find((d) => d.allocations.some((a) => a.subcontractPaymentId === payParam));
    if (linked) setError(`這期款項已經在放款單 ${linked.disbursementNo} 上，不用再開。`);
    else if (!row) setError("找不到這期未付款項，可能已經付款或金額是 0。");
    else openCreateFromGroup({ key: row.vendorId ?? "", vendorId: row.vendorId, vendorName: row.vendorName ?? "未指定廠商", rows: [row] }, [row]);
    const params = new URLSearchParams(searchParams.toString());
    params.delete("pay");
    router.replace(params.size > 0 ? `${pathname}?${params.toString()}` : pathname, { scroll: false });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 只看網址參數與資料是否載好
  }, [payParam, loading, stale, summary]);

  const formRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (formOpen) formRef.current?.scrollIntoView?.({ block: "start" });
  }, [formOpen]);

  function openCreateBlank() {
    const inScope = companies.find((c) => c.id === companyId && isCompanyActive(c))?.id;
    setFormInitial({ payeeKind: "vendor", payingCompanyId: inScope ?? (defaultActiveCompanyId(companies) || null), status: "draft", allocations: [] });
    setSaveError(null);
    setAcceptanceBlocked(false);
    setFormOpen(true);
  }

  const [approvingId, setApprovingId] = useState<string | null>(null);
  const pendingApprovals = disbursements.filter((d) => d.status === "pending_approval");
  async function handleApprove(id: string) {
    if (!window.confirm("核准這張放款單？核准後就可以放款。")) return;
    setApprovingId(id);
    try { await approveDisbursement(id); await reloadAll(); }
    catch (err) { setError(humanizeDisbursementError(err, "核准失敗")); }
    finally { setApprovingId(null); }
  }

  async function handleCreate(body: DisbursementInput) {
    setSaving(true);
    setSaveError(null);
    try {
      // 第八輪：「其他」收款名稱與名冊廠商相近（409 payee_name_similar）→ 問「確為不同公司」說明、帶 confirmDistinctReason 重送。
      await withSimilarNameConfirm(
        (_conflict, reason) => createDisbursement(reason ? { ...body, confirmDistinctReason: reason } : body),
        (m) => window.prompt(m),
      );
      setFormOpen(false);
      setFormInitial(undefined);
      setAcceptanceBlocked(false);
      await reloadAll();
      setView("records");
    } catch (err) {
      setAcceptanceBlocked((err as ApiError)?.code === "acceptance_required");
      setSaveError(humanizeDisbursementError(err, "建立失敗"));
    } finally {
      setSaving(false);
    }
  }

  const unreceived = openReceivables?.summary;
  const recordsBase = { records: disbursements, total: recordsTotal, loading, stale };

  return (
    <>
      <Card>
        <div className="grid grid-cols-2 gap-4 sm:grid-cols-4 lg:grid-cols-7">
          <Stat label="未收合計" value={fmtMoney(unreceived?.unreceivedTotal)} tone="text-red-600" hint={unreceived ? `${unreceived.count} 期` : undefined} />
          <Stat label="逾期" value={unreceived ? `${unreceived.overdueCount} 期` : "—"} tone="text-amber-600" />
          <Stat label="應付未付" value={fmtMoney(summary?.unpaidPayableTotal)} tone="text-amber-600" />
          <Stat label="可放款（已核准）" value={fmtMoney(readyToPay.total)} tone="text-emerald-700" hint={`${readyToPay.count} 張`} />
          <Stat label="本月放款" value={fmtMoney(summary?.monthTotal)} hint={manualPaidHint(manualPaid?.monthCount, manualPaid?.monthTotal)} />
          <Stat label="本年放款" value={fmtMoney(summary?.yearTotal)} hint={manualPaidHint(manualPaid?.yearCount, manualPaid?.yearTotal)} />
          <Stat label="本年代扣" value={fmtMoney(summary?.yearWithheldTotal)} tone="text-gray-700" />
        </div>
      </Card>

      <ErrorText>{error}</ErrorText>

      <Card>
        <div className="flex flex-wrap items-center gap-3">
          {/* 2026-12-28 會計選單合併：檢視切換改由頁面頂部的子分頁列負責（請款＝客戶請款／應收催收，放款＝應付建單／放款紀錄…），這裡只留目前檢視名稱與關鍵字。 */}
          <h2 className="text-sm font-semibold text-gray-700">{VIEW_HEADINGS[view]}</h2>
          <div className="grow" />
          {view !== "records" && (
            <input
              className={`${inputCls} md:w-72`}
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="關鍵字：專案序號／合約編號／名稱／客戶／廠商／放款單號"
              aria-label="關鍵字"
            />
          )}
        </div>
      </Card>

{(view === "payables" || view === "records") && (
        <Card>
          <div className="flex flex-wrap items-center gap-3">
            <h2 className="text-sm font-semibold text-gray-900">放款待處理：{pendingApprovals.length} 張待核准</h2>
            <div className="grow" />
            <button type="button" onClick={openCreateBlank} className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700">＋ 手動新增放款</button>
          </div>
          {pendingApprovals.length === 0 ? (
            <p className="mt-2 text-sm text-gray-500">目前沒有待核准的放款單。要放款：上方手動新增，或在下方應付清單勾選期款建單送簽。</p>
          ) : (
            <ul className="mt-3 divide-y divide-gray-100">
              {pendingApprovals.map((d) => (
                <li key={d.id} className="flex flex-wrap items-center gap-3 py-2 text-sm">
                  <span className="font-medium">{d.disbursementNo}</span>
                  <span>{d.payeeName}</span>
                  <span className="tabular-nums font-semibold">{fmtMoney(d.amount)}</span>
                  {d.purpose && <span className="text-gray-500">{d.purpose}</span>}
                  <div className="grow" />
                  <button type="button" disabled={stale || approvingId === d.id} onClick={() => void handleApprove(d.id)} className="rounded-lg bg-emerald-600 px-4 py-1.5 text-sm font-medium text-white hover:bg-emerald-700 disabled:opacity-50">{approvingId === d.id ? "核准中…" : "核准放款"}</button>
                </li>
              ))}
            </ul>
          )}
        </Card>
      )}

      {view === "ledger" &&
        (loading && !summary ? (
          <Card>
            <Empty>載入中…</Empty>
          </Card>
        ) : (
          <LedgerView
            ledger={ledger}
            disbursements={disbursements}
            payablesAcceptance={payablesAcceptance}
            acceptanceTracked={acceptanceTracked}
            today={today}
            loading={loading || (scope === "all" && !allReceivables)}
            stale={stale}
            q={q}
            scope={scope}
            onScopeChange={setScope}
            onPaid={reloadAll}
          />
        ))}
      {view === "receivables" && <ReceivablesView q={q} />}
      {view === "payables" && (
        <PayablesView
          payables={shownPayables}
          activeDisbursements={activeDisbursements}
          acceptanceTracked={acceptanceTracked}
          loading={loading}
          stale={stale}
          q={q}
          onCreateFromGroup={openCreateFromGroup}
        />
      )}
      {view === "records" && (
        <RecordsView vendors={vendors} companies={companies} projects={projects} reloadKey={reloadKey} base={recordsBase} onChanged={reloadAll} onCreateBlank={openCreateBlank} />
      )}

      {formOpen && (
        <div ref={formRef}>
        <Card>
          <div className="mb-3 flex items-center justify-between">
            <h2 className="text-sm font-semibold text-gray-700">新增匯款</h2>
            <span className="text-xs text-gray-400">方式：{Object.values(DISBURSEMENT_METHOD_LABELS).join(" / ")}</span>
          </div>
          <DisbursementForm
            vendors={vendors}
            companies={companies}
            projects={projects}
            payables={payables}
            initial={formInitial}
            acceptanceBlocked={acceptanceBlocked}
            canForceAcceptance={isHr}
            submitLabel="建立匯款"
            busy={saving}
            error={saveError}
            onSubmit={handleCreate}
            onVendorCreated={(vendor) => setVendors((cur) => (cur.some((v) => v.id === vendor.id) ? cur : [...cur, vendor]))}
            onCancel={() => {
              setFormOpen(false);
              setFormInitial(undefined);
              setAcceptanceBlocked(false);
            }}
          />
        </Card>
        </div>
      )}
    </>
  );
}

/** 卡片只算放款單；直接在專案頁填放款日的另外提示，兩邊數字才對得起來。 */
function manualPaidHint(count: number | undefined, total: number | undefined): string | undefined {
  return count ? `另有 ${count} 筆 ${fmtMoney(total ?? 0)} 元只登記在專案頁` : undefined;
}

function Stat({ label, value, tone = "text-gray-900", hint }: { label: string; value: string; tone?: string; hint?: string }) {
  return (
    <div>
      <p className="text-xs text-gray-500">{label}</p>
      <p className={`text-xl font-semibold tabular-nums ${tone}`}>{value}</p>
      {hint && <p className="text-[11px] text-gray-400">{hint}</p>}
    </div>
  );
}

export default function Page() {
  return (
    <Suspense
      fallback={
        <Card>
          <Empty>載入中…</Empty>
        </Card>
      }
    >
      <BillingDisbursementsPage />
    </Suspense>
  );
}
