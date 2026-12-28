"use client";

/**
 * 財務總覽（原「老闆總覽」，2026-12-28 改名；2026-12-27 業主）：一進「專案與財務」就看到每個專案進度、哪些錢要
 * 請款、哪些錢要付廠商與團隊；核心是待審核放款——會計在專案明細/請款與放款
 * 建單送簽，這裡老闆一鍵核准或退回（同一組簽核端點，申請人不能簽自己的單）。
 * 數字彙總在 lib/finance-overview.ts，全部接既有 API。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { Card, Empty, ErrorText, PrimaryButton } from "@/components/admin-ui";
import { CompanyHiddenNote } from "@/components/CompanySwitcher";
import { belongsToCompany, currentCompanyId, useCompanyScope, useOnCompanyChange } from "@/lib/company-scope";
import { formatMoney3 as fmt } from "@/lib/money";
import { buildFinanceOverview } from "@/lib/finance-overview";
import { RECEIVABLE_STATE_HINTS } from "@/lib/billing-disbursement";
import { getReceivables, listProjectsExt, receivableBadges, type ProjectListItem, type ReceivableRow } from "@/lib/projects-ext-api";
import { statusLabel } from "@/lib/projects-api";
import {
  approveDisbursement,
  getPayables,
  getPendingDisbursementApprovals,
  humanizeDisbursementError,
  listDisbursements,
  rejectDisbursement,
  type Disbursement,
  type Payable,
  type PendingDisbursementApproval,
} from "@/lib/disbursements-api";
import { listBonusRuns, runGrandAmount, type BonusRun } from "@/lib/bonus-api";

const SHOW = 8;

function Tile({ label, amount, sub, href, tone }: { label: string; amount: string; sub: string; href: string; tone?: "red" | "amber" | "green" }) {
  const color = tone === "red" ? "text-red-700" : tone === "amber" ? "text-amber-700" : tone === "green" ? "text-emerald-700" : "text-gray-900";
  return (
    <Link href={href} className="rounded-xl border border-gray-200 bg-white px-3 py-2.5 hover:border-gray-300">
      <div className="text-xs text-gray-500">{label}</div>
      <div className={`text-lg font-bold leading-tight ${color}`}>{amount}</div>
      <div className="text-xs text-gray-400">{sub}</div>
    </Link>
  );
}

function SectionTitle({ children, count, href, linkLabel }: { children: string; count: number; href: string; linkLabel: string }) {
  return (
    <div className="mb-2 flex items-center gap-2">
      <h2 className="text-sm font-semibold text-gray-800">{children}</h2>
      <span className="rounded-full bg-gray-100 px-2 py-0.5 text-xs font-medium text-gray-600">{count}</span>
      <span className="grow" />
      <Link href={href} className="text-xs hover:underline" style={{ color: "var(--brand)" }}>{linkLabel} →</Link>
    </div>
  );
}

export default function FinanceOverviewPage() {
  const [receivables, setReceivables] = useState<ReceivableRow[]>([]);
  const [allPayables, setPayables] = useState<Payable[]>([]);
  const [acceptanceTracked, setAcceptanceTracked] = useState(false);
  const [allPending, setPending] = useState<PendingDisbursementApproval[]>([]);
  const [approved, setApproved] = useState<Disbursement[]>([]);
  const [allBonusRuns, setBonusRuns] = useState<BonusRun[] | null>(null);
  const [allProjects, setProjects] = useState<ProjectListItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [comment, setComment] = useState<Record<string, string>>({});
  const [showAllProjects, setShowAllProjects] = useState(false);
  // 業主：資料攤開、兩步內找到——兩張清單預設列最急的幾筆，按一下就在原地全部攤開，不用跳頁。
  const [showAllCollect, setShowAllCollect] = useState(false);
  // 沒有「請款與放款」權限（HR 預設沒有）：應付／已核准放款讀不到，其餘照常顯示，不整頁歸零。
  const [noDisbursementAccess, setNoDisbursementAccess] = useState(false);
  const [showAllPay, setShowAllPay] = useState(false);

  // 左下角公司切換（同「請款與放款」口徑）：請款看專案的公司，放款看付款公司；獎金批次不分公司，看單一公司時不列。
  const company = useCompanyScope();
  const { companyId } = company;
  const loadSeq = useRef(0);

  const load = useCallback(async () => {
    void companyId; // 換公司就重抓
    const scopeId = currentCompanyId();
    const seq = ++loadSeq.current;
    setLoading(true);
    try {
      // 部分載入（2026-12-28）：五支 API 各自成敗。以前 Promise.all 一支 403（例如 HR 預設
      // 沒有「請款與放款」權限，應付／放款單被擋）整頁數字全變 0，看起來像資料不見。
      const [recvR, payR, pendR, apprR, projR] = await Promise.allSettled([
        getReceivables("all", "all", scopeId),
        getPayables(),
        getPendingDisbursementApprovals({ scope: "all" }).catch(() => getPendingDisbursementApprovals()),
        listDisbursements({ status: "approved", companyId: scopeId ?? undefined }),
        listProjectsExt(),
      ]);
      // 獎金批次只有 HR/老闆看得到；會計 403 → 整塊不顯示，不算錯誤。
      const runs = await listBonusRuns().then((r) => r.runs).catch(() => null);
      if (seq !== loadSeq.current) return;
      const is403 = (r: PromiseSettledResult<unknown>) =>
        r.status === "rejected" && (r.reason as { status?: unknown } | null)?.status === 403;
      const noAccess = is403(payR) || is403(apprR);
      setNoDisbursementAccess(noAccess);
      if (recvR.status === "fulfilled") setReceivables(recvR.value.receivables);
      if (payR.status === "fulfilled") {
        setPayables(payR.value.payables);
        setAcceptanceTracked(!!payR.value.acceptanceTracked);
      } else setPayables([]);
      if (pendR.status === "fulfilled") setPending(pendR.value.disbursements);
      if (apprR.status === "fulfilled") setApproved(apprR.value.disbursements);
      else setApproved([]);
      if (projR.status === "fulfilled") setProjects(projR.value.projects ?? []);
      setBonusRuns(runs);
      // 權限擋下的不算錯誤（下方有白話說明）；其他失敗才顯示錯誤訊息。
      const firstError = [recvR, pendR, projR, ...(noAccess ? [] : [payR, apprR])]
        .find((r) => r.status === "rejected") as PromiseRejectedResult | undefined;
      setError(firstError ? humanizeDisbursementError(firstError.reason, "載入失敗") : null);
    } catch (e) {
      if (seq === loadSeq.current) setError(humanizeDisbursementError(e, "載入失敗"));
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }, [companyId]);

  // 換公司先清掉上一家的數字，讀取失敗時才不會混在一起。
  useOnCompanyChange(() => { setReceivables([]); setApproved([]); });
  useEffect(() => { void load(); }, [load]);

  const payables = useMemo(() => allPayables.filter((p) => belongsToCompany(company, p.payingCompanyId || p.projectCompanyId)), [allPayables, company]);
  const pending = useMemo(() => allPending.filter((d) => belongsToCompany(company, d.payingCompanyId)), [allPending, company]);
  const projects = useMemo(() => allProjects.filter((p) => belongsToCompany(company, p.companyId)), [allProjects, company]);
  const bonusRuns = companyId ? null : allBonusRuns;

  const ov = useMemo(
    () => buildFinanceOverview({ receivables, payables, pendingApprovals: pending, approvedDisbursements: approved, bonusRuns, projects, acceptanceTracked }),
    [receivables, payables, pending, approved, bonusRuns, projects, acceptanceTracked],
  );
  const t = ov.totals;
  const teamRuns = (bonusRuns ?? []).filter((r) => r.status === "pending_approval" || r.status === "approved");
  const vendorTop = useMemo(() => [...payables].sort((a, b) => b.netAmount - a.netAmount), [payables]);

  async function decide(row: PendingDisbursementApproval, ok: boolean) {
    const reason = (comment[row.id] ?? "").trim();
    if (!ok && !reason) { setError("退回必須填原因，會計才知道要改什麼。"); return; }
    if (ok && !window.confirm(`核准放款 ${fmt(row.amount)} 給「${row.payeeName}」？`)) return;
    setBusyId(row.id); setError(null); setMsg(null);
    try {
      if (ok) {
        const res = await approveDisbursement(row.id, reason || undefined);
        setMsg(res.status === "approved" ? `${row.disbursementNo} 已核准，可以放款了。` : `${row.disbursementNo} 已送往第 ${res.currentStep} 關。`);
      } else {
        await rejectDisbursement(row.id, reason);
        setMsg(`${row.disbursementNo} 已退回，會計會收到通知。`);
      }
      setComment((c) => ({ ...c, [row.id]: "" }));
      await load();
    } catch (e) {
      setError(humanizeDisbursementError(e, ok ? "核准失敗" : "退回失敗"));
    } finally { setBusyId(null); }
  }

  if (loading) return <Card><Empty>載入中…</Empty></Card>;

  return (
    <div className="space-y-4">
      <ErrorText>{error}</ErrorText>
      {noDisbursementAccess && (
        <p className="rounded-md bg-amber-50 px-3 py-2 text-sm leading-6 text-amber-800">
          你的帳號目前沒有看「請款與放款金額明細」的權限，所以「待付廠商」「已核准・可放款」先不顯示（不是沒有資料）。
          這類金額預設管理員（HR／老闆）與會計能看；你的角色被改成看不到，需要看的話，請老闆到「管理 → 權限總覽」，
          把你角色的「請款與放款（含金額明細）」改成檢視或編輯。
        </p>
      )}
      {msg && <p className="rounded-md bg-emerald-50 px-3 py-2 text-sm text-emerald-700">{msg}</p>}

      <CompanyHiddenNote>{(allPending.length > pending.length || (allBonusRuns ?? []).length > 0) && `其他公司的放款單與團隊獎金（不分公司）不在這裡。`}</CompanyHiddenNote>

      {/* 總額一眼看清 */}
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 xl:grid-cols-6">
        <Tile label="待請款（還沒跟客戶請）" amount={fmt(t.unbilledAmount)} sub={`${t.unbilledCount} 期`} href="/admin/disbursements?view=receivables" tone={t.unbilledCount ? "amber" : undefined} />
        <Tile label="已請款未收" amount={fmt(t.unreceivedAmount)} sub={t.overdueCount ? `${t.unreceivedCount} 期・逾期 ${t.overdueCount} 期 ${fmt(t.overdueAmount)}` : `${t.unreceivedCount} 期`} href="/admin/disbursements?view=receivables" tone={t.overdueCount ? "red" : undefined} />
        <Tile label="待審核放款" amount={fmt(t.pendingApprovalAmount)} sub={`${t.pendingApprovalCount} 張${t.pendingMineCount ? `・輪到我 ${t.pendingMineCount} 張` : ""}`} href="/admin/disbursements/approvals" tone={t.pendingMineCount ? "amber" : undefined} />
        <Tile label="已核准・可放款" amount={noDisbursementAccess ? "—" : fmt(t.readyToPayAmount)} sub={noDisbursementAccess ? "無權限看金額" : `${t.readyToPayCount} 張`} href="/admin/disbursements" tone={!noDisbursementAccess && t.readyToPayCount ? "green" : undefined} />
        <Tile label="待付廠商" amount={noDisbursementAccess ? "—" : fmt(t.payableAmount)} sub={noDisbursementAccess ? "無權限看金額" : `${t.payableCount} 期${t.payableUnacceptedCount ? `・未驗收 ${t.payableUnacceptedCount} 期` : ""}`} href="/admin/disbursements?view=payables" />
        {t.teamPendingAmount != null && (
          <Tile label="待付團隊獎金" amount={fmt(t.teamPendingAmount)} sub={`${t.teamPendingCount} 批`} href="/admin/bonus-sheet" />
        )}
      </div>

      {/* 核心：待審核放款 */}
      <Card>
        <SectionTitle count={pending.length} href="/admin/disbursements/approvals" linkLabel="簽核清單">待審核放款（會計申請、老闆確認）</SectionTitle>
        {pending.length === 0 ? <Empty>目前沒有待審核的放款申請</Empty> : (
          <div className="divide-y">
            {pending.map((d) => (
              <div key={d.id} className="py-3 first:pt-0 last:pb-0">
                <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                  <span className="text-base font-bold text-gray-900">{fmt(d.amount)}</span>
                  <span className="font-medium text-gray-800">{d.payeeName}</span>
                  {d.allocationLabel && <span className="text-sm text-gray-500">{d.allocationLabel}</span>}
                  <span
                    className={`cursor-help rounded-full px-2 py-0.5 text-xs font-medium ${d.mine ? "bg-amber-50 text-amber-700" : "bg-gray-100 text-gray-500"}`}
                    title={d.mine ? "這一關輪到你：在下方填備註後按「核准放款」或「退回」（退回必填原因，單子回到草稿）" : "這一關不是你簽：等列出的簽核人處理；全部關卡簽完才會變成「已核准・可放款」"}
                  >
                    {d.mine ? "輪到我審核" : `卡在第 ${d.currentStepOrder}/${d.totalSteps} 關${d.candidateNames.length ? `：${d.candidateNames.join("、")}` : ""}`}
                  </span>
                  <span className="grow" />
                  <Link href={`/admin/disbursements/${d.id}`} className="text-xs hover:underline" style={{ color: "var(--brand)" }}>明細</Link>
                </div>
                <div className="mt-0.5 text-sm text-gray-500">
                  {[d.purpose, d.note, `申請：${d.submittedByName ?? d.createdByName ?? "—"}`].filter(Boolean).join("・")}
                </div>
                {d.mine && (
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    <input
                      className="min-w-[12rem] grow rounded border border-gray-300 px-2 py-1.5 text-sm"
                      value={comment[d.id] ?? ""}
                      onChange={(e) => setComment((c) => ({ ...c, [d.id]: e.target.value }))}
                      placeholder="備註（核准選填、退回必填原因）"
                      maxLength={250}
                    />
                    <PrimaryButton onClick={() => void decide(d, true)} disabled={busyId === d.id}>
                      {busyId === d.id ? "處理中…" : "核准放款"}
                    </PrimaryButton>
                    <button type="button" onClick={() => void decide(d, false)} disabled={busyId === d.id}
                      className="rounded-md border border-red-200 px-3 py-2 text-sm text-red-600 hover:bg-red-50 disabled:opacity-50">
                      退回
                    </button>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </Card>

      {/* 專案進度卡 */}
      <Card>
        <SectionTitle count={ov.projects.length} href="/admin/projects" linkLabel="專案列表">專案進度</SectionTitle>
        {ov.projects.length === 0 ? <Empty>目前沒有專案</Empty> : (
          <>
            <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
              {(showAllProjects ? ov.projects : ov.projects.slice(0, SHOW + 4)).map((p) => (
                <Link key={p.projectId} href={`/admin/projects/${p.projectId}`} className="rounded-xl border border-gray-200 px-3 py-2.5 hover:border-gray-300">
                  <div className="flex items-baseline gap-2">
                    <span className="min-w-0 break-words font-medium text-gray-900">{p.name}</span>
                    <span className="shrink-0 rounded-full bg-gray-100 px-1.5 py-0.5 text-[11px] text-gray-500">{statusLabel(p.status)}</span>
                    {p.overdueCount > 0 && <span className="shrink-0 rounded-full bg-red-50 px-1.5 py-0.5 text-[11px] font-medium text-red-700">逾期 {p.overdueCount} 期</span>}
                  </div>
                  {p.receiptPct != null && (
                    <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-gray-100">
                      <div className="h-full rounded-full bg-emerald-500" style={{ width: `${Math.min(100, p.receiptPct)}%` }} />
                    </div>
                  )}
                  <div className="mt-1.5 text-xs leading-5 text-gray-500">
                    收款 {p.receiptPct != null ? `${p.receiptPct}%` : "—"}（已收 {fmt(p.receivedTotal)}／應收 {fmt(p.receivableTotal)}）
                    {p.unreceivedTotal > 0 && <>・未收 <b className="text-gray-800">{fmt(p.unreceivedTotal)}</b></>}
                    {p.unbilledCount > 0 && <>・待請款 {p.unbilledCount} 期</>}
                    {p.nextDueOn && <>・最近到期 {p.nextDueOn}</>}
                    {p.payableCount > 0 && <><br />待付廠商 <b className="text-gray-800">{fmt(p.payableAmount)}</b>（{p.payableCount} 期）</>}
                  </div>
                </Link>
              ))}
            </div>
            {ov.projects.length > SHOW + 4 && (
              <button type="button" onClick={() => setShowAllProjects((v) => !v)} className="mt-2 text-xs hover:underline" style={{ color: "var(--brand)" }}>
                {showAllProjects ? "收合" : `還有 ${ov.projects.length - (SHOW + 4)} 個專案，全部顯示`}
              </button>
            )}
          </>
        )}
      </Card>

      <div className="grid gap-4 xl:grid-cols-2">
        {/* 待請款＋未收 */}
        <Card>
          <SectionTitle count={ov.toBill.length + ov.toCollect.length} href="/admin/disbursements?view=receivables" linkLabel="應收催收">要跟客戶收的錢</SectionTitle>
          {ov.toBill.length + ov.toCollect.length === 0 ? <Empty>沒有待請款或未收的期別</Empty> : (
            <ul className="divide-y text-sm">
              {(showAllCollect ? [...ov.toCollect, ...ov.toBill] : [...ov.toCollect, ...ov.toBill].slice(0, SHOW)).map((r) => (
                <li key={r.billingId}>
                  <Link href={`/admin/projects/${r.projectId}`} className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 py-2 hover:underline sm:flex-nowrap">
                    {receivableBadges(r).map((b) => <span key={b.key} title={RECEIVABLE_STATE_HINTS[b.key]} className={`shrink-0 cursor-help rounded-full px-1.5 py-0.5 text-[11px] font-medium ${b.className}`}>{b.label}</span>)}
                    <span className="min-w-0 grow break-words text-gray-700">{r.projectName} 第{r.installmentNo}期{r.clientName ? `・${r.clientName}` : ""}</span>
                    {r.plannedOn && <span className="shrink-0 text-xs text-gray-400">{r.plannedOn}</span>}
                    <b className={r.state === "overdue" ? "shrink-0 text-red-700" : "shrink-0 text-gray-900"}>{fmt(r.unreceived ?? r.amount)}</b>
                  </Link>
                </li>
              ))}
            </ul>
          )}
          {ov.toBill.length + ov.toCollect.length > SHOW && (
            <p className="mt-1 text-xs text-gray-400">
              {showAllCollect ? `共 ${ov.toBill.length + ov.toCollect.length} 期，已全部顯示。` : `共 ${ov.toBill.length + ov.toCollect.length} 期，上方顯示最急的 ${SHOW} 期。`}
              <button type="button" onClick={() => setShowAllCollect((v) => !v)} className="ml-1 hover:underline" style={{ color: "var(--brand)" }}>
                {showAllCollect ? "收合" : "全部顯示"}
              </button>
            </p>
          )}
        </Card>

        {/* 待付廠商＋團隊 */}
        <Card>
          <SectionTitle count={payables.length + teamRuns.length} href="/admin/disbursements?view=payables" linkLabel="應付建單">要付出去的錢</SectionTitle>
          {payables.length + teamRuns.length === 0 ? <Empty>{noDisbursementAccess ? "廠商期款金額需要「請款與放款」權限才看得到（見上方說明）" : "目前沒有待付的廠商期款或團隊獎金"}</Empty> : (
            <ul className="divide-y text-sm">
              {teamRuns.map((r) => (
                <li key={r.id}>
                  <Link href="/admin/bonus-sheet" className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 py-2 hover:underline sm:flex-nowrap">
                    <span className="shrink-0 cursor-help rounded-full bg-violet-50 px-1.5 py-0.5 text-[11px] font-medium text-violet-700" title={r.status === "pending_approval" ? "獎金批次已送出，等老闆核准（點進獎金表處理）" : "老闆已核准，還沒發放（點進獎金表處理）"}>團隊獎金</span>
                    <span className="min-w-0 grow break-words text-gray-700">{r.label}（{r.totals.employeeCount} 人）{r.status === "pending_approval" ? "・待老闆核准" : "・已核准待發"}</span>
                    <b className="shrink-0 text-gray-900">{fmt(runGrandAmount(r.totals))}</b>
                  </Link>
                </li>
              ))}
              {(showAllPay ? vendorTop : vendorTop.slice(0, SHOW)).map((p) => (
                <li key={p.subcontractPaymentId}>
                  <Link href={`/admin/projects/${p.projectId}`} className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 py-2 hover:underline sm:flex-nowrap">
                    <span
                      className={`shrink-0 cursor-help rounded-full px-1.5 py-0.5 text-[11px] font-medium ${acceptanceTracked && !p.acceptedOn ? "bg-orange-50 text-orange-700" : "bg-gray-100 text-gray-600"}`}
                      title={acceptanceTracked && !p.acceptedOn ? "這期還沒驗收，不能放款：先在專案頁按「驗收確認」" : "廠商期款，還沒付：到「應付建單」勾選建立放款單"}
                    >
                      {acceptanceTracked && !p.acceptedOn ? "未驗收" : "廠商"}
                    </span>
                    <span className="min-w-0 grow break-words text-gray-700">{p.vendorName ?? "未指定廠商"}・{p.projectName} 第{p.installmentNo}期</span>
                    <b className="shrink-0 text-gray-900">{fmt(p.netAmount)}</b>
                  </Link>
                </li>
              ))}
            </ul>
          )}
          {payables.length > SHOW && (
            <p className="mt-1 text-xs text-gray-400">
              {showAllPay ? `廠商共 ${payables.length} 期，已全部顯示。` : `廠商共 ${payables.length} 期，上方顯示金額最大的 ${SHOW} 期。`}
              <button type="button" onClick={() => setShowAllPay((v) => !v)} className="ml-1 hover:underline" style={{ color: "var(--brand)" }}>
                {showAllPay ? "收合" : "全部顯示"}
              </button>
            </p>
          )}
        </Card>
      </div>
    </div>
  );
}
