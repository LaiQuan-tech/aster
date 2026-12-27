"use client";

import { departmentOptionsOf, projectOptionsOf } from "@/lib/entity-options";
import { SearchableSelect } from "@/components/SearchableSelect";
import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { formatMoney3 as money } from "@/lib/money";
import { MoneyInput } from "@/components/MoneyInput";
import { AddDisciplineOptionButton, DesignDisciplineDatalist } from "@/components/DesignDisciplineInput";
import { ClientCombo } from "@/components/ClientCombo";
import { ManageOptionsButton } from "@/components/ManageOptions";
import { DESIGN_DISCIPLINE_LIST_KEY } from "@/lib/design-discipline-options";
import { QuickNewClientForm } from "@/components/QuickNewClientForm";
import { VendorCombo } from "@/components/VendorCombo";
import { Button, ErrorText, PrimaryButton, inputCls, labelCls } from "@/components/admin-ui";
import type { Department, Employee } from "@/lib/admin-api";
import type { Vendor } from "@/lib/company-api";
import { companyOptions, isCompanyActive } from "@/lib/company-options";
import {
  INVOICE_TYPE_LABELS,
  PAYMENT_METHOD_LABELS,
  PROJECT_KIND_LABELS,
  PROJECT_KIND_ORDER,
  disciplineLabel,
  type Client,
  type ClientInput,
  type Company,
  type CreateProjectExtBody,
  type InvoiceType,
  type PaymentMethod,
  type ProjectListItem,
} from "@/lib/projects-ext-api";
import {
  PROJECT_NO_MAX,
  addProjectApplicationBilling,
  emptyProjectApplicationDraft,
  hasAdvancedValues,
  removeProjectApplicationBilling,
  projectApplicationAmounts,
  projectApplicationErrors,
  projectApplicationSchedule,
  projectApplicationVisibility,
  projectApplicationWarnings,
  GUILD_REPAYMENT_NOTE_MAX,
  selectedCompanyId,
  toAuthorizedCreateProjectBody,
  type ProjectApplicationDraft,
  overrideReasonRequired,
} from "./project-application-form";
import { RoleSharePctInputs, RoleShareReadOnlyBadge } from "./RoleSharePctCard";
import { STAGE_HEADER_HINTS } from "@/lib/project-application-sheet";
import { roleSharePctDraftOf, type RoleSharePct } from "@/lib/project-share-calculation";
import { OTHER_EXPENSES_NOTE, deptForLead, fiscalYearForOpenedOn, scopeAmountHint } from "@/lib/project-form-links";
import { sheet } from "@/lib/sheet-styles";
import {
  CLOSING_DAY_PLACEHOLDER,
  FISCAL_YEAR_HINT,
  GUILD_REPAYMENT_NOTE_PLACEHOLDER,
  PAYMENT_DAY_PLACEHOLDER,
  PROJECT_NO_PLACEHOLDER,
  SITE_AREA_UNIT,
} from "@/lib/project-application-copy";

import { EmployeeCombobox } from "@/components/EmployeeCombobox";
function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="overflow-hidden rounded-lg border border-gray-200">
      <h3 className="border-b border-gray-200 bg-gray-50 px-4 py-2 text-sm font-semibold text-gray-900">
        {title}
      </h3>
      <div className="p-4">{children}</div>
    </section>
  );
}

interface ProjectApplicationFormProps {
  clients: Client[];
  /** 名冊 → 公司主體：申請單左上角「承接公司」下拉的選項（已停用的不列）；預設選 isDefault 那間。 */
  companies: Company[];
  departments: Department[];
  employees: Employee[];
  vendors: Vendor[];
  disciplines: string[];
  mainProjects: ProjectListItem[];
  vatRate: number;
  canFinance: boolean;
  /** 分潤寫入權（只有老闆／platform_admin）：分潤模式、獎金池、各角色分潤趴數可填且會送出。 */
  canBonus: boolean;
  /** 看得到分潤（HR／老闆）：各角色分潤趴數區塊要不要畫；看得到但不能改＝唯讀。省略＝跟著 canBonus。 */
  canSeeBonus?: boolean;
  /** 租戶是否已指定老闆（唯讀提示文字用）。 */
  bossConfigured?: boolean;
  /** 租戶的新專案起始值（ProjectSettings.defaultSharePctByRole），預填進「各角色分潤趴數」。 */
  roleShareDefaults?: RoleSharePct | null;
  saving: boolean;
  apiError: string | null;
  onSubmit: (body: CreateProjectExtBody) => Promise<void>;
  onCreateClient: (body: ClientInput) => Promise<Client>;
  /** 協力廠商下拉快速新增建好後通知呼叫端更新名冊。 */
  onVendorCreated?: (vendor: Vendor) => void;
  /** 重新抓客戶名冊（客戶名稱格聚焦時呼叫：別的分頁剛新增的客戶才選得到）。 */
  onRefreshClients?: () => Promise<void>;
  /** 後台左下角目前切在哪家公司；null／省略＝全集團（預設公司）。 */
  scopeCompanyId?: string | null;
}

export function ProjectApplicationForm({
  clients,
  companies,
  departments,
  employees,
  vendors,
  disciplines,
  mainProjects,
  vatRate,
  canFinance,
  canBonus,
  canSeeBonus,
  bossConfigured = true,
  roleShareDefaults,
  saving,
  apiError,
  onSubmit,
  onCreateClient,
  onVendorCreated,
  onRefreshClients,
  scopeCompanyId,
}: ProjectApplicationFormProps) {
  const [draft, setDraft] = useState<ProjectApplicationDraft>(() =>
    emptyProjectApplicationDraft(new Date().toLocaleDateString("sv-SE"), disciplines, roleShareDefaults),
  );
  // 新專案起始值通常比表單晚到：使用者還沒動過「各角色分潤趴數」就跟著換成起始值。
  const roleShareTouched = useRef(false);
  useEffect(() => {
    if (roleShareTouched.current) return;
    setDraft((current) => ({ ...current, sharePctByRole: roleSharePctDraftOf(roleShareDefaults) }));
  }, [roleShareDefaults]);
  /** 最後一次有值的開案日與負責人部門：中途清空再填，仍認得出目前的值是自動帶的。 */
  const lastOpenedOn = useRef("");
  const lastLeadDeptId = useRef("");
  function changeOpenedOn(openedOn: string) {
    lastOpenedOn.current = draft.openedOn || lastOpenedOn.current;
    const previous = lastOpenedOn.current;
    setDraft((d) => ({ ...d, openedOn, fiscalYear: fiscalYearForOpenedOn(d.fiscalYear, previous, openedOn) }));
  }
  function changeLead(leadEmpId: string) {
    const deptOf = (empId: string) => employees.find((e) => e.id === empId)?.dept_id;
    lastLeadDeptId.current = deptOf(draft.leadEmpId) || lastLeadDeptId.current;
    const previous = lastLeadDeptId.current;
    setDraft((d) => ({ ...d, leadEmpId, deptId: deptForLead(d.deptId, previous, deptOf(leadEmpId)) }));
  }
  const showRoleShare = canSeeBonus ?? canBonus;
  /** 「進階」：使用者自己開合；裡面有值時一定展開。 */
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [formErrors, setFormErrors] = useState<string[]>([]);
  /** 「＋ 新增客戶」表單：null＝收起；字串＝展開並預填的名稱（共用 QuickNewClientForm，既有專案申請單也用同一個）。 */
  const [newClientName, setNewClientName] = useState<string | null>(null);

  useEffect(() => {
    setDraft((current) => ({
      ...current,
      engineers: Object.fromEntries(
        disciplines.map((discipline) => [discipline, current.engineers[discipline] ?? { vendorId: "", name: "", amount: "" }]),
      ),
    }));
  }, [disciplines]);

  const selectedClient = clients.find((client) => client.id === draft.clientId) ?? null;
  // 新專案只能選啟用的公司：已停用的不列（新表單沒有「原本已存」的公司要保留）。
  const selectableCompanies = companies.filter(isCompanyActive);
  // 草稿的 companyId 留空＝沒動過；顯示與送出都用 selectedCompanyId 解成預設公司，名冊晚到也不會卡空值。
  // 後台左下角切在某家公司時，沒動過的預設就是那家（停用的不算）；送出的跟畫面上顯示的一樣。
  const scopeCompany = scopeCompanyId && selectableCompanies.some((company) => company.id === scopeCompanyId) ? scopeCompanyId : "";
  const companyId = selectedCompanyId(draft.companyId || scopeCompany, selectableCompanies);
  const companyChoices = companyOptions(selectableCompanies, null, { markDefault: true });
  const amounts = useMemo(() => projectApplicationAmounts(draft, vatRate), [draft, vatRate]);
  const schedule = useMemo(() => projectApplicationSchedule(draft), [draft]);
  const scopeHint = canFinance ? scopeAmountHint(draft.designScope.map((row) => row.amount), draft.contractAmount) : null;
  const warnings = useMemo(() => (canFinance ? projectApplicationWarnings(draft) : []), [draft, canFinance]);
  const visibility = projectApplicationVisibility({ canFinance, canBonus });

  function patch<K extends keyof ProjectApplicationDraft>(key: K, value: ProjectApplicationDraft[K]) {
    setDraft((current) => ({ ...current, [key]: value }));
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const errors = projectApplicationErrors(draft);
    setFormErrors(errors);
    if (errors.length > 0) return;
    // 承接公司：使用者沒選（或選的已不在名冊）＝送 null，由後端補租戶預設公司（同編輯頁）。
    const chosenCompany = draft.companyId && selectableCompanies.some((company) => company.id === draft.companyId) ? draft.companyId : draft.companyId ? "" : scopeCompany;
    await onSubmit(toAuthorizedCreateProjectBody({ ...draft, companyId: chosenCompany }, { canFinance, canBonus }));
  }

  return (
    <form onSubmit={submit} className="space-y-4">
      <div className="border-b border-gray-200 pb-3 text-gray-900">
        <div className="flex flex-wrap items-end justify-between gap-2">
          <div>
            <img src="/brand/aster-logo.svg" alt="ASTER" className="h-6 w-auto" />
            {/* 左上角：這案由哪間公司承接（名冊 → 公司主體）。只有一間也照樣顯示成只有一個選項的下拉。 */}
            <label className={`${labelCls} mt-1`} htmlFor="project-company">承接公司</label>
            <div className="min-w-[16rem] max-w-full">
              <SearchableSelect
                id="project-company"
                options={companyChoices.map((option) => ({ id: option.id, label: option.label, searchText: option.label }))}
                value={companyId}
                onChange={(id) => patch("companyId", id)}
                disabled={companyChoices.length === 0}
                placeholder={companyChoices.length === 0 ? "尚未設定公司主體" : "輸入公司名稱搜尋"}
                ariaLabel="承接公司"
                inputClassName={`${inputCls} text-sm font-medium`}
                clearable={false}
              />
            </div>
          </div>
          <h2 className={sheet.title}>專案申請單</h2>
          <div className="grid grid-cols-[auto_12rem] items-center gap-2 text-sm">
            <span>開案日期</span>
            <input className={inputCls} type="date" value={draft.openedOn} aria-label="開案日期" onChange={(event) => changeOpenedOn(event.target.value)} />
          </div>
        </div>
        <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-[2fr_1fr]">
          <div className="sm:col-span-2 lg:col-span-1">
            <label className={labelCls}>工程名稱 *</label>
            <input className={inputCls} value={draft.name} onChange={(event) => patch("name", event.target.value)} placeholder="請輸入工程名稱" />
          </div>
          <div>
            <label className={labelCls} htmlFor="project-no">合約編號</label>
            <input id="project-no" className={inputCls} value={draft.projectNo} maxLength={PROJECT_NO_MAX} onChange={(event) => patch("projectNo", event.target.value)} placeholder={PROJECT_NO_PLACEHOLDER} />
          </div>
        </div>
      </div>

      <Section title="專案明細">
        <div>
          <label className={labelCls}>設計地點</label>
          <input className={inputCls} value={draft.siteAddress} onChange={(event) => patch("siteAddress", event.target.value)} />
        </div>
        <div className="mt-4">
          <div className="mb-2 flex items-center justify-between">
            <span className="flex items-baseline gap-2">
              <label className={labelCls}>設計內容（科別／服務項目）</label>
              <ManageOptionsButton listKey={DESIGN_DISCIPLINE_LIST_KEY} label="管理科別" />
            </span>
            <Button type="button" variant="secondary" size="sm" onClick={() => patch("designScope", [...draft.designScope, { discipline: "", item: "", amount: "" }])}>＋ 新增一列</Button>
          </div>
          <div className="space-y-2">
            {draft.designScope.map((row, index) => (
              <div key={index} className="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_2fr_10rem_auto]">
                <div className="flex items-center gap-2">
                  <input className={inputCls} list="project-discipline-options" value={row.discipline} placeholder="科別" onChange={(event) => patch("designScope", draft.designScope.map((item, rowIndex) => rowIndex === index ? { ...item, discipline: event.target.value } : item))} />
                  <AddDisciplineOptionButton value={row.discipline} />
                </div>
                <input className={inputCls} value={row.item} placeholder="服務項目" onChange={(event) => patch("designScope", draft.designScope.map((item, rowIndex) => rowIndex === index ? { ...item, item: event.target.value } : item))} />
                {visibility.showFinanceFields ? <MoneyInput className={inputCls} value={row.amount} placeholder="金額" onValueChange={(v) => patch("designScope", draft.designScope.map((item, rowIndex) => rowIndex === index ? { ...item, amount: v } : item))} /> : <span />}
                <button type="button" className="px-2 text-sm text-red-500" onClick={() => patch("designScope", draft.designScope.filter((_, rowIndex) => rowIndex !== index))}>移除</button>
              </div>
            ))}
          </div>
          <DesignDisciplineDatalist id="project-discipline-options" />
          {scopeHint ? <p className="mt-2 text-xs text-amber-700" data-testid="scope-amount-hint">{scopeHint}</p> : null}
        </div>
      </Section>

      <Section title="客戶與發票資料">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="sm:col-span-2">
            <label className={labelCls}>客戶名稱</label>
            <div className="flex flex-wrap items-start gap-2">
              <ClientCombo clients={clients} clientId={draft.clientId || null} onRefresh={onRefreshClients} onChange={(id) => patch("clientId", id ?? "")} onCreateNew={(name) => setNewClientName(name)} />
              <button type="button" className="rounded-md border border-slate-300 px-3 py-2 text-sm" onClick={() => setNewClientName((current) => (current === null ? "" : null))}>{newClientName !== null ? "取消新增客戶" : "＋ 新增客戶"}</button>
            </div>
          </div>
          {newClientName !== null ? (
            <QuickNewClientForm
              key={newClientName}
              className="sm:col-span-2"
              clients={clients}
              initialName={newClientName}
              onCreate={onCreateClient}
              onPicked={(client) => {
                patch("clientId", client.id);
                setNewClientName(null);
              }}
            />
          ) : null}
          <div><label className={labelCls}>發票地址</label><div className={`${inputCls} min-h-10 bg-slate-50 text-slate-600`}>{selectedClient?.invoiceAddress || "—"}</div></div>
          <div><label className={labelCls}>電話／傳真</label><div className={`${inputCls} min-h-10 bg-slate-50 text-slate-600`}>{[selectedClient?.phone, selectedClient?.fax].filter(Boolean).join(" ／ ") || "—"}</div></div>
          <div><label className={labelCls}>採購承辦</label><div className={`${inputCls} min-h-10 bg-slate-50 text-slate-600`}>{[selectedClient?.contactName, selectedClient?.contactPhone].filter(Boolean).join(" ／ ") || "—"}</div></div>
          <div><label className={labelCls}>統一編號</label><div className={`${inputCls} min-h-10 bg-slate-50 text-slate-600`}>{selectedClient?.taxId || "—"}</div></div>
          <div><label className={labelCls}>發票聯式</label><select className={inputCls} value={draft.invoiceType} onChange={(event) => patch("invoiceType", event.target.value as InvoiceType | "")}><option value="">沿用客戶預設{selectedClient?.invoiceType ? `（${INVOICE_TYPE_LABELS[selectedClient.invoiceType]}）` : ""}</option>{(Object.keys(INVOICE_TYPE_LABELS) as InvoiceType[]).map((value) => <option key={value} value={value}>{INVOICE_TYPE_LABELS[value]}</option>)}</select></div>
          <div><label className={labelCls}>付款方式</label><select className={inputCls} value={draft.paymentMethod} onChange={(event) => patch("paymentMethod", event.target.value as PaymentMethod | "")}><option value="">沿用客戶預設{selectedClient?.paymentMethod ? `（${PAYMENT_METHOD_LABELS[selectedClient.paymentMethod]}）` : ""}</option>{(Object.keys(PAYMENT_METHOD_LABELS) as PaymentMethod[]).map((value) => <option key={value} value={value}>{PAYMENT_METHOD_LABELS[value]}</option>)}</select></div>
          <div><label className={labelCls}>結帳日</label><input className={inputCls} value={draft.closingDay} onChange={(event) => patch("closingDay", event.target.value)} placeholder={selectedClient?.closingDay ?? CLOSING_DAY_PLACEHOLDER} /></div>
          <div><label className={labelCls}>付款日</label><input className={inputCls} value={draft.paymentDay} onChange={(event) => patch("paymentDay", event.target.value)} placeholder={selectedClient?.paymentDay ?? PAYMENT_DAY_PLACEHOLDER} /></div>
        </div>
      </Section>

      {visibility.showFinanceFields ? (
        <Section title="銷售金額（未稅）">
          {/* 訂單類型（2026-12-10，比照編輯頁「訂單」格）：填了金額就要選；再點一次＝取消勾選。 */}
          <div className="mb-3 flex flex-wrap items-center gap-x-2 gap-y-1 text-sm" role="radiogroup" aria-label="訂單" data-testid="new-project-order-document">
            <span className="text-gray-600">訂單：</span>
            {([["contract", "合約書"], ["quotation", "報價單"]] as const).map(([type, label]) => (
              <button
                key={type}
                type="button"
                role="radio"
                aria-checked={draft.orderDocType === type}
                className="rounded-md border border-gray-300 bg-white px-1 hover:border-gray-400 focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)]"
                onClick={() => patch("orderDocType", draft.orderDocType === type ? "" : type)}
              >
                <span aria-hidden="true">{draft.orderDocType === type ? "■" : "□"}</span>{label}
              </button>
            ))}
            <span className="text-xs text-slate-500">合約書＝已簽約（付款階段依 % 算各期金額）；報價單＝還沒簽約（不試算、不課印花稅）。</span>
          </div>
          <div className="grid grid-cols-1 overflow-hidden rounded-lg border border-gray-300 text-center text-[13px] sm:grid-cols-3">
            <label className="border-b border-gray-200 sm:border-b-0 sm:border-r"><span className="block bg-gray-50 px-3 py-2 text-xs font-medium text-gray-600">銷售金額（未稅）</span><MoneyInput className="w-full border-t border-gray-200 px-3 py-3 text-right tabular-nums focus:outline-none focus:ring-2 focus:ring-inset focus:ring-[var(--brand)]" value={draft.contractAmount} onValueChange={(v) => patch("contractAmount", v)} placeholder="可直接輸入" /></label>
            <div className="border-b border-gray-200 sm:border-b-0 sm:border-r"><span className="block bg-gray-50 px-3 py-2 text-xs font-medium text-gray-600">營業稅（{vatRate * 100}%）</span><p className="px-3 py-3 text-right tabular-nums">{money(amounts.taxAmount)}</p></div>
            <div><span className="block bg-gray-50 px-3 py-2 text-xs font-medium text-gray-600">含稅總額</span><p className="px-3 py-3 text-right font-semibold tabular-nums">{money(amounts.amountTotal)}</p></div>
          </div>
          {visibility.showBonusFields && draft.contractAmount.trim() !== "" ? <p className="mt-2 text-xs text-slate-500" data-testid="new-project-bonus-hint">建立後請到專案頁設定獎金比例和成員，設好才會自動結算獎金。</p> : null}
        </Section>
      ) : null}

      {visibility.showFinanceFields ? (
        <Section title="付款階段">
          <div className="mb-3 flex flex-wrap gap-3 text-sm">
            <span className={`rounded-full px-3 py-1 font-medium ${schedule.percentageTotal > 100 ? "bg-red-50 text-red-700" : "bg-slate-100 text-slate-700"}`}>一般期款比例合計 {schedule.percentageTotal}%</span>
            <span className="rounded-full bg-slate-100 px-3 py-1 text-slate-700">一般期款合計 {money(schedule.effectiveTotal)}</span>
            {schedule.rows.some((row) => row.residueApplied !== 0) ? <span className="rounded-full bg-amber-50 px-3 py-1 text-amber-700">末期已吸收尾差</span> : null}
          </div>
          <div className={sheet.frame}>
            <table className={`min-w-[980px] ${sheet.table}`}>
              <thead><tr>{["期別", "名稱", "%", "預估金額", "指定金額", "指定理由", "預計日", "備註"].map((h) => <th key={h} className={`${sheet.th} whitespace-nowrap`}><span title={STAGE_HEADER_HINTS[h]} className="cursor-help underline decoration-dotted decoration-gray-400 underline-offset-2">{h}</span></th>)}<th className={`${sheet.th} whitespace-nowrap`}><span className="sr-only">移除</span></th></tr></thead>
              <tbody>{draft.billings.map((row, index) => {
                const computed = schedule.rows.find((item) => item.installmentNo === row.installmentNo);
                const update = (next: Partial<(typeof draft.billings)[number]>) => patch("billings", draft.billings.map((item, rowIndex) => rowIndex === index ? { ...item, ...next } : item));
                return <tr key={row.key ?? `stage-${row.installmentNo}`} className={sheet.row}><td className={`${sheet.td} text-center tabular-nums`}>{row.installmentNo}</td><td className={`${sheet.td} !p-1`}><input className={sheet.input} value={row.milestone} onChange={(event) => update({ milestone: event.target.value })} /></td><td className={`${sheet.td} !p-1`}><input className={sheet.input} type="number" min="0" max="100" step="any" value={row.percentage} onChange={(event) => update({ percentage: event.target.value })} /></td><td className={`${sheet.td} ${sheet.num} ${(computed?.effectiveAmount ?? 0) < 0 ? "bg-red-50 text-red-700" : ""}`}>{money(computed?.effectiveAmount ?? null)}{computed?.residueApplied ? <span className="ml-1 block text-[10px] text-amber-700">尾差 {computed.residueApplied > 0 ? "+" : ""}{computed.residueApplied.toLocaleString()}</span> : null}</td><td className={`${sheet.td} !p-1`}><MoneyInput className={sheet.input} value={row.overrideAmount} onValueChange={(v) => update({ overrideAmount: v })} /></td><td className={`${sheet.td} !p-1`}><input aria-label={`第 ${row.installmentNo} 期指定理由`} className={`${sheet.input} ${overrideReasonRequired(row) && !row.overrideReason.trim() ? "bg-red-50 ring-1 ring-red-400" : ""}`} placeholder={overrideReasonRequired(row) ? "必填" : row.overrideAmount.trim() !== "" ? "可不填（未填 %）" : undefined} value={row.overrideReason} onChange={(event) => update({ overrideReason: event.target.value })} /></td><td className={`${sheet.td} !p-1`}><input className={sheet.input} type="date" value={row.plannedOn} onChange={(event) => update({ plannedOn: event.target.value })} /></td><td className={`${sheet.td} !p-1`}><input className={sheet.input} value={row.note} onChange={(event) => update({ note: event.target.value })} /></td><td className={`${sheet.td} text-center`}><button type="button" className="px-2 text-xs text-red-500 disabled:cursor-not-allowed disabled:text-slate-300" disabled={draft.billings.length <= 1 || row.kind === "guild_advance"} title={row.kind === "guild_advance" ? "技師公會代墊固定一列，不能移除" : draft.billings.length <= 1 ? "至少保留一期" : `移除第 ${row.installmentNo} 期（其餘期別自動重新編號）`} onClick={() => setDraft((current) => removeProjectApplicationBilling(current, row.installmentNo))}>移除</button></td></tr>;
              })}</tbody>
            </table>
          </div>
          <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs text-slate-500">期數不限：新增的期別排在技師公會代墊之前，期別自動編號；移除後其餘期別重新編號。完全沒填的新增列建立時會略過。</p>
            <Button type="button" variant="secondary" size="sm" onClick={() => setDraft((current) => addProjectApplicationBilling(current))}>＋ 新增一期</Button>
          </div>
          {warnings.length > 0 ? <ul className="mt-3 list-disc space-y-1 rounded-lg border border-amber-200 bg-amber-50 p-3 pl-7 text-sm text-amber-800" data-testid="new-project-warnings">{warnings.map((message) => <li key={message}>{message}</li>)}</ul> : null}
        </Section>
      ) : null}

      <Section title="協力技師／發包單位">
        <p className="mb-3 text-sm text-slate-500">此處選擇協力單位並填寫發包金額；建立專案時會同步建立正式發包資料，付款與代扣歷程可在「專案明細」繼續維護。</p>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {disciplines.map((discipline) => {
            const assignment = draft.engineers[discipline] ?? { vendorId: "", name: "", amount: "" };
            return <div key={discipline}><p className="mb-1 text-sm font-medium text-slate-600">{disciplineLabel(discipline)}</p><VendorCombo vendors={vendors} vendorId={assignment.vendorId || null} name={assignment.name || null} onVendorCreated={onVendorCreated} onChange={(value) => patch("engineers", { ...draft.engineers, [discipline]: { ...assignment, vendorId: value.vendorId ?? "", name: value.name ?? "" } })} />{visibility.showFinanceFields ? <MoneyInput className={`${inputCls} mt-1 text-xs`} value={assignment.amount} onValueChange={(v) => patch("engineers", { ...draft.engineers, [discipline]: { ...assignment, amount: v } })} placeholder="預估發包／技師金額" /> : null}</div>;
          })}
        </div>
      </Section>

      <Section title="發包與費用摘要">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="rounded-lg bg-slate-50 p-3 text-sm text-slate-500">上方金額會同步建立各科別的正式發包資料；需要分期付款時，請於建案後在「專案明細」設定付款期程。</div>
          {visibility.showFinanceFields ? <div><label className={labelCls}>其他支出（差旅、規費等）</label><MoneyInput className={inputCls} value={draft.otherExpenses} onValueChange={(v) => patch("otherExpenses", v)} /><p className="mt-1 text-xs text-slate-500">{OTHER_EXPENSES_NOTE}</p></div> : null}
        </div>
      </Section>

      <Section title="內部專案設定">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div><label className={labelCls}>歸屬年度</label><input className={inputCls} type="number" min="1" max="2100" value={draft.fiscalYear} onChange={(event) => patch("fiscalYear", event.target.value)} placeholder={FISCAL_YEAR_HINT} /></div>
          <div><label className={labelCls}>案件類型</label><select className={inputCls} value={draft.kind} onChange={(event) => patch("kind", event.target.value as ProjectApplicationDraft["kind"])}>{PROJECT_KIND_ORDER.map((kind) => <option key={kind} value={kind}>{PROJECT_KIND_LABELS[kind]}</option>)}</select></div>
          <div><label className={labelCls}>專案負責人</label><EmployeeCombobox options={employees.map((employee) => ({ id: employee.id, label: `${employee.name}${employee.emp_no ? `（${employee.emp_no}）` : ""}`, searchText: `${employee.emp_no ?? ""} ${employee.name}` }))} value={draft.leadEmpId} onChange={changeLead} emptyLabel="不指定" ariaLabel="專案負責人" /></div>
          <div><label className={labelCls}>所屬部門</label><SearchableSelect options={departmentOptionsOf(departments)} value={draft.deptId} onChange={(id) => patch("deptId", id)} placeholder="輸入部門名稱搜尋" emptyLabel="不指定" ariaLabel="所屬部門" /></div>
          <div className="sm:col-span-2"><label className={labelCls}>說明</label><textarea className={inputCls} rows={3} value={draft.description} onChange={(event) => patch("description", event.target.value)} /></div>
        </div>
      </Section>

      <details
        className="overflow-hidden rounded-lg border border-gray-200"
        open={advancedOpen || hasAdvancedValues(draft)}
        onToggle={(event) => setAdvancedOpen(event.currentTarget.open)}
        data-testid="new-project-advanced"
      >
        <summary className="cursor-pointer bg-gray-50 px-4 py-2 text-sm font-semibold text-gray-900">進階<span className="ml-2 text-xs font-normal text-slate-500">專案序號、設計面積、母案等，用不到可以不填</span></summary>
        <div className="grid grid-cols-1 gap-3 p-4 sm:grid-cols-2">
          <div>
            <label className={labelCls}>專案序號</label>
            <input className={inputCls} value={draft.code} onChange={(event) => patch("code", event.target.value)} placeholder="留空由系統自動產生" />
          </div>
          <div>
            <label className={labelCls}>設計面積</label>
            <div className="flex items-center gap-2"><input className={inputCls} type="number" min="0" step="any" value={draft.siteAreaM2} onChange={(event) => patch("siteAreaM2", event.target.value)} /><span className="shrink-0 text-sm text-slate-500">{SITE_AREA_UNIT}</span></div>
          </div>
          {draft.kind !== "main" ? <div><label className={labelCls}>母案</label><SearchableSelect options={projectOptionsOf(mainProjects)} value={draft.parentProjectId} onChange={(id) => patch("parentProjectId", id)} placeholder="輸入母案編號／名稱搜尋" emptyLabel="先不選（之後可在專案明細補）" ariaLabel="母案" /></div> : null}
          {visibility.showFinanceFields ? (
            <div>
              <label className={labelCls} htmlFor="new-project-guild-repayment">審迄還款（技師公會代墊）</label>
              <input id="new-project-guild-repayment" className={inputCls} maxLength={GUILD_REPAYMENT_NOTE_MAX} value={draft.guildRepaymentNote} placeholder={GUILD_REPAYMENT_NOTE_PLACEHOLDER} onChange={(event) => patch("guildRepaymentNote", event.target.value)} />
            </div>
          ) : null}
          {/* 2026-10-27 分潤簡化：「指定金額」模式停用，新專案一律百分比（draft.shareMode 固定 pool_pct），不再顯示模式下拉。 */}
          {draft.shareMode === "pool_pct" && visibility.showBonusFields ? <div><label className={labelCls}>獎金池總額</label><MoneyInput className={inputCls} value={draft.bonusPool} onValueChange={(v) => patch("bonusPool", v)} /><p className="mt-1 text-xs text-slate-500">只有本案沒設獎金比例時才用得到。</p></div> : null}
        </div>
      </details>

      {showRoleShare ? (
        <Section title="各角色分潤趴數">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs text-slate-500">
              本案新增成員時依角色自動帶入（每位成員的趴數）。預填的是「設定 → 進階功能」的新專案起始值
              {canBonus ? "，可依本案調整；四格全空白＝本案不設定。" : "，建立後由老闆在專案明細的申請單調整。"}
            </p>
            {!canBonus ? <RoleShareReadOnlyBadge bossConfigured={bossConfigured} /> : null}
          </div>
          <RoleSharePctInputs
            draft={draft.sharePctByRole}
            idPrefix="new-project-role-share"
            disabled={!canBonus || saving}
            onChange={(role, value) => {
              roleShareTouched.current = true;
              setDraft((current) => ({ ...current, sharePctByRole: { ...current.sharePctByRole, [role]: value } }));
            }}
          />
        </Section>
      ) : null}

      {formErrors.length > 0 ? <div className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700"><ul className="list-disc pl-5">{formErrors.map((message) => <li key={message}>{message}</li>)}</ul></div> : null}
      <ErrorText>{apiError}</ErrorText>
      <div className="flex justify-end"><PrimaryButton type="submit" disabled={saving}>{saving ? "建立中…" : "建立專案並開啟明細"}</PrimaryButton></div>
    </form>
  );
}
