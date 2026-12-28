"use client";

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import dynamic from "next/dynamic";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Card, Empty, ErrorText, useToast } from "@/components/admin-ui";
import { ListCount, ListCountFooter } from "@/components/ListCount";
import { ShowMore, useShowMore } from "@/components/ShowMore";
import { getDepartments, getEmployees, type Department, type Employee } from "@/lib/admin-api";
import { isEmployeeActive } from "@/lib/employee-status";
import { listVendors, type Vendor } from "@/lib/company-api";
import {
  getProjectSettings,
  updateProjectSettings,
  PROJECT_STATUS_ORDER,
  PROJECT_STATUS_LABELS,
  PROJECT_SORT_LABELS,
  type ProjectStatus,
  type ProjectSettings,
  type ProjectSort,
  type SortDir,
} from "@/lib/projects-api";
import {
  listProjectsExt,
  createProjectExtWithConfirm,
  listClients,
  listCompanies,
  createClient,
  engineerDisciplinesOf,
  humanizeClientError,
  clientSaveWarningText,
  humanizeProjectExtError,
  downloadProjectRegisterXlsx,
  type ProjectListItem,
  type Client,
  type ClientInput,
  type Company,
  type CreateProjectExtBody,
  type P3SettingsLite,
} from "@/lib/projects-ext-api";
import {
  MASKED,
  SHOW_HIDDEN_STORAGE_KEY,
  isTextSelected,
  frozenRegisterColumnCount,
  registerColumnWidthsPx,
  registerFrozenLeftPx,
  registerRowCells,
  visibleRegisterColumns,
} from "@/lib/project-register";
import { belongsToCompany, useCompanyScope } from "@/lib/company-scope";
import { CompanyHiddenNote } from "@/components/CompanySwitcher";
import { getMeCached } from "@/lib/ess-state";
import { latestOnly } from "@/lib/latest-only";
import { fetchPage, peekPage } from "@/lib/page-cache";
import { createAndOpenProject } from "./_components/project-application-form";

// 新增專案的申請單預設收起：程式碼等第一次展開才下載。
const ProjectApplicationForm = dynamic(() => import("./_components/ProjectApplicationForm").then((m) => m.ProjectApplicationForm), {
  loading: () => <p className="text-sm text-gray-500">載入中…</p>,
});

/** 先畫幾列；其餘按「顯示更多」。篩選、筆數、匯出都以全部資料計算。 */
const ROWS_PER_BATCH = 100;

type RegisterColumns = ReturnType<typeof visibleRegisterColumns>;

/** 總表的一列。捲動、量寬、開關申請單時不重畫。 */
const RegisterRow = memo(function RegisterRow({ project: p, seq, disciplines, columns, frozenLeft, frozenCount, onOpen }: {
  project: ProjectListItem;
  seq: number;
  disciplines: string[];
  columns: RegisterColumns;
  frozenLeft: number[];
  frozenCount: number;
  onOpen: (href: string) => void;
}) {
  const cells = registerRowCells(
    { seq, code: p.code, projectNo: p.projectNo ?? null, clientName: p.clientName ?? null, name: p.name || "（未命名）", register: p.register },
    disciplines,
  );
  const href = `/admin/projects/${p.id}`;
  return (
    <tr
      className="group cursor-pointer"
      title={p.locked ? "舊階段（已被新階段取代）：金額以已請款計" : p.archivedAt ? "已封存" : undefined}
      // 整列可點進明細；點到列內的連結／按鈕／表單元件時交給它自己處理。
      onClick={(e) => {
        if ((e.target as HTMLElement).closest("a,button,input,select,textarea,label")) return;
        // 在格子裡拖曳選字（要複製）放開時不導頁。
        if (isTextSelected(window.getSelection())) return;
        if (e.metaKey || e.ctrlKey) window.open(href, "_blank");
        else onOpen(href);
      }}
      // 中鍵點整列＝開新分頁（同一般連結）。
      onAuxClick={(e) => {
        if (e.button !== 1) return;
        if ((e.target as HTMLElement).closest("a,button,input,select,textarea,label")) return;
        e.preventDefault();
        window.open(href, "_blank");
      }}
    >
      {columns.map((c, i) => {
        const frozen = i < frozenCount;
        const text = cells[c.index];
        return (
          <td
            key={c.header}
            // 已封存（勾「顯示已封存」才會出現）用淡灰底區分；凍結欄也要有底色才蓋得住捲過去的欄。
            className={`border-b border-r border-gray-200 px-1.5 py-1.5 group-hover:bg-gray-50 ${
              p.archivedAt ? "bg-gray-50 text-gray-500" : "bg-white"
            } ${
              frozen ? "sticky z-10" : ""
            } ${c.align === "right" ? "whitespace-nowrap text-right tabular-nums" : c.align === "left" ? "break-words text-left" : "break-words text-center"} ${
              text === MASKED ? "text-gray-300" : ""
            }`}
            style={frozen ? { left: frozenLeft[i] } : undefined}
            title={text === MASKED ? "無權限檢視此案金額" : undefined}
          >
            {c.index === 1 ? (
              <Link href={href} className="font-mono text-xs font-medium hover:underline" style={{ color: "var(--brand)" }}>
                {text || "—"}
              </Link>
            ) : (
              text
            )}
          </td>
        );
      })}
    </tr>
  );
});

export default function AdminProjectsPage() {
  const toast = useToast();
  const router = useRouter();
  const [projects, setProjects] = useState<ProjectListItem[]>([]);
  // 總表的科別發包欄（Q 欄起；租戶設定順序，後端已依權限推好）。
  const [registerDisciplines, setRegisterDisciplines] = useState<string[]>([]);
  const [exporting, setExporting] = useState(false);
  // 原檔 I:N（已收帳款…發包）預設隱藏；使用者打開後記在自己的瀏覽器。
  const [showHiddenColumns, setShowHiddenColumns] = useState(false);
  useEffect(() => {
    try {
      if (localStorage.getItem(SHOW_HIDDEN_STORAGE_KEY) === "1") setShowHiddenColumns(true);
    } catch {
      // 讀不到就用預設（隱藏）。
    }
  }, []);
  // 總表外框的實際寬度：容器比欄寬加總寬時把多餘寬度分給各欄填滿（lib/project-register.ts
  // 的 registerColumnWidthsPx），右側不留空白。0＝還沒量到，先用欄寬加總畫，量到再撐開。
  const [tableBox, setTableBox] = useState<HTMLDivElement | null>(null);
  const [tableBoxWidth, setTableBoxWidth] = useState(0);
  useEffect(() => {
    if (!tableBox) return;
    const measure = () => {
      // clientWidth 不含邊框與直向捲軸，正好是表格能用的寬；量不到（測試環境）就維持原值。
      const w = Math.floor(tableBox.clientWidth);
      if (Number.isFinite(w) && w > 0) setTableBoxWidth((prev) => (prev === w ? prev : w));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(tableBox);
    // 表格也一起觀察：資料列增減讓直向捲軸出現／消失時，外框尺寸沒變、可用寬卻差一個捲軸寬，
    // 只看外框量不到；表格高度變了就重量（寬度沒變時 measure 不會觸發重畫，不會迴圈）。
    if (tableBox.firstElementChild) observer.observe(tableBox.firstElementChild);
    return () => observer.disconnect();
  }, [tableBox]);
  // 專案申請單整張可收放（業主 2026-10-07）：預設收起，點標題列展開、再點一下收起。
  // 收起只是 hidden，不卸載，填到一半的內容會保留。
  const [formOpen, setFormOpen] = useState(false);
  /** 第一次展開才掛載；之後收起只是隱藏。 */
  const [formMounted, setFormMounted] = useState(false);
  const [clients, setClients] = useState<Client[]>([]);
  // 名冊 → 公司主體：申請單左上角「承接公司」下拉的選項（預設選 isDefault 那間）。
  const [companies, setCompanies] = useState<Company[]>([]);
  const [depts, setDepts] = useState<Department[]>([]);
  const [emps, setEmps] = useState<Employee[]>([]);
  const [vendors, setVendors] = useState<Vendor[]>([]);
  const [disciplines, setDisciplines] = useState<string[]>(() => engineerDisciplinesOf(null));
  const [vatRate, setVatRate] = useState(0.05);
  const [canFinance, setCanFinance] = useState(false);
  const [canBonus, setCanBonus] = useState(false);
  // 分潤改版 #6：分潤寫入只有老闆（後端 /project-settings 回 canEditBonus）。看得到（HR）≠ 改得了。
  const [canEditBonus, setCanEditBonus] = useState(false);
  /** I-1：各角色趴數只給老闆＋算獎金的人看；舊 API 沒有旗標＝看得到。 */
  const [canSeeSharePct, setCanSeeSharePct] = useState(false);
  const [bossConfigured, setBossConfigured] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  /** 列表（或名冊）載入失敗；跟 error 分開，新增專案、存設定的錯誤不會被當成列表讀不到。 */
  const [loadError, setLoadError] = useState<string | null>(null);

  // 檢視選項：封存的要向後端要（預設不回），案情篩選在前端做就好。
  const [includeArchived, setIncludeArchived] = useState(false);
  const [statusFilter, setStatusFilter] = useState<ProjectStatus | "">("");
  // B4：列表排序——欄位＋方向，換了就重打 GET /projects。
  // 2026-12-11 業主：預設照專案單號（後端自然排序、沒有單號的排最後），方向維持遞減。
  const [sort, setSort] = useState<ProjectSort>("code");
  const [dir, setDir] = useState<SortDir>("desc");
  // M14：歸屬年度篩選（後端 ?year=），""＝全部年度（預設）。
  const [yearFilter, setYearFilter] = useState<string>("");

  // 自動封存設定（模組四第 2 條）
  const [settings, setSettings] = useState<ProjectSettings | null>(null);
  const [savingSettings, setSavingSettings] = useState(false);

  const [saving, setSaving] = useState(false);

  /** 換排序／年度／封存時只採用最後一次的列表（lib/latest-only.ts）。 */
  const [runLatest] = useState(latestOnly);
  /** 名冊、設定、權限（不隨排序／篩選變動）：進頁抓一次，之後沿用；失敗就清掉，下次換條件時一起重試。 */
  const staticLoad = useRef<Promise<void> | null>(null);

  async function loadStatic() {
    const [cl, comp, d, e, st, ven, me] = await Promise.all([
      listClients(),
      // 公司名冊拿不到不該讓整個專案列表掛掉：退成空陣列，下拉會顯示「尚未設定公司主體」。
      listCompanies().catch(() => ({ companies: [] as Company[] })),
      // 同 [id]/page.tsx：GET /departments 還是 HR 限定，會計拿不到就給空清單，
      // 不要讓整個專案列表因為一個下拉選單掛掉。
      getDepartments().catch(() => ({ departments: [] as Department[] })),
      getEmployees(),
      getProjectSettings(),
      listVendors(),
      getMeCached(),
    ]);
    // 科別與稅率也在同一份 /project-settings 裡，不另外再打一次。
    const p3 = st.settings as Partial<P3SettingsLite>;
    setSettings(st.settings);
    setClients(cl.clients);
    setCompanies(comp.companies);
    setDepts(d.departments);
    setEmps(e.employees.filter((x) => isEmployeeActive(x)));
    setVendors(ven.vendors);
    setDisciplines(engineerDisciplinesOf(p3.disciplines));
    setVatRate(p3.vatRate ?? 0.05);
    setCanFinance(["hr_admin", "platform_admin", "accountant"].includes(me.role));
    setCanBonus(["hr_admin", "platform_admin"].includes(me.role));
    setCanEditBonus(st.canEditBonus === true);
    setCanSeeSharePct(st.canSeeSharePct !== false);
    setBossConfigured(st.bossConfigured === true);
  }

  function showList(p: Awaited<ReturnType<typeof listProjectsExt>>) {
    setProjects(p.projects);
    setRegisterDisciplines(p.registerDisciplines ?? []);
  }

  async function load() {
    setError(null);
    setLoadError(null);
    // 名冊晚到不擋列表；失敗只顯示錯誤，下次換條件時一起重試。
    staticLoad.current ??= loadStatic().catch((err) => {
      staticLoad.current = null;
      setError((cur) => cur ?? (err instanceof Error ? err.message : "載入失敗"));
    });
    const query = { includeArchived, sort, dir, year: yearFilter ? Number(yearFilter) : null, view: "register" as const };
    const key = `/projects?${JSON.stringify(query)}`;
    // 剛看過同一組條件：先畫上次的，背景更新。
    const old = peekPage<Awaited<ReturnType<typeof listProjectsExt>>>(key);
    if (old) showList(old);
    setLoading(!old);
    try {
      const listed = await runLatest(() => fetchPage(key, () => listProjectsExt(query)));
      if (listed.stale) return; // 又換了條件：由最後那次收尾
      showList(listed.value);
    } catch (err) {
      const message = err instanceof Error ? err.message : "載入失敗";
      setError(message);
      setLoadError(message);
    }
    setLoading(false);
  }

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [includeArchived, sort, dir, yearFilter]);

  /** 一筆都還沒讀到就失敗：列表位置顯示錯誤，不能說「尚無專案」。 */
  const listFailed = !loading && loadError !== null && projects.length === 0;

  // 總表會列出已被取代的舊階段；沒勾「顯示已封存」時不讓它出現在母案選單。
  const mainProjects = useMemo(() => projects.filter((p) => (p.kind ?? "main") === "main" && (includeArchived || !p.archivedAt)), [projects, includeArchived]);

  async function submit(body: CreateProjectExtBody) {
    setSaving(true);
    setError(null);
    try {
      await createAndOpenProject(body, (b) => createProjectExtWithConfirm(b, (m) => window.prompt(m)), (href) => router.push(href));
    } catch (err) {
      const msg = err instanceof Error ? err.message : "建立失敗";
      setError(
        msg.includes("code_taken")
          ? `編號 ${body.code ?? ""} 已被使用。請換一個，或清空讓系統自動產號。`
          : msg.includes("code_generation_failed")
            ? "系統產號連續碰撞，請稍候再試一次。"
            : humanizeProjectExtError(err, msg),
      );
    } finally {
      setSaving(false);
    }
  }

  async function submitNewClient(body: ClientInput): Promise<Client> {
    setError(null);
    try {
      const res = await createClient(body);
      setClients((cs) => [...cs, res.client]);
      // 0078 起同統編允許多個客戶名稱：存檔成功仍提示與哪幾家同統編
      const warning = clientSaveWarningText(res);
      if (warning) toast.show(warning, "info");
      return res.client;
    } catch (err) {
      setError(humanizeClientError(err, "新增客戶失敗"));
      throw err;
    }
  }

  const company = useCompanyScope();
  const ofCompany = useMemo(() => projects.filter((p) => belongsToCompany(company, p.companyId)), [projects, company]);
  const shown = useMemo(() => (statusFilter ? ofCompany.filter((p) => p.status === statusFilter) : ofCompany), [ofCompany, statusFilter]);
  const paging = useShowMore(shown.length, ROWS_PER_BATCH, [company.companyId, statusFilter, yearFilter, sort, dir, includeArchived].join("|"));
  const statusCounts = useMemo(
    () => PROJECT_STATUS_ORDER.map((v) => ({ label: PROJECT_STATUS_LABELS[v], value: projects.filter((p) => p.status === v).length })).filter((e) => e.value > 0),
    [projects],
  );
  const openProject = useCallback((href: string) => router.push(href), [router]);
  /** 專案沒填公司、名冊又沒有預設公司：不屬於任何一家，只在全集團看得到。 */
  const unattributed = company.companies.some((c) => c.isDefault) ? 0 : projects.filter((p) => !p.companyId).length;
  /**
   * 年度下拉的選項：目前列表上出現過的年度 ∪ 今年 ∪ 已選的年度（篩到只剩自己時
   * 才不會把選項弄不見），由新到舊。刻意不另外打 API——年度就是資料裡的維度。
   */
  const yearOptions = useMemo(
    () =>
      [
        ...new Set<number>([
          new Date().getFullYear(),
          ...(yearFilter ? [Number(yearFilter)] : []),
          ...projects.map((p) => p.fiscalYear).filter((y): y is number => typeof y === "number"),
        ]),
      ].sort((a, b) => b - a),
    [projects, yearFilter],
  );

  async function saveSettings(patch: Partial<ProjectSettings>) {
    setSavingSettings(true);
    setError(null);
    try {
      const res = await updateProjectSettings(patch);
      setSettings(res.settings);
    } catch (err) {
      setError(err instanceof Error ? err.message : "儲存設定失敗");
    } finally {
      setSavingSettings(false);
    }
  }

  const columns = useMemo(() => visibleRegisterColumns(registerDisciplines, showHiddenColumns), [registerDisciplines, showHiddenColumns]);
  // 每欄實際寬：最小寬＝原檔欄寬換算，容器更寬時多餘寬度分給工程名稱／備註／客戶等欄填滿容器；
  // 容器較窄維持最小寬、橫向捲動。凍結欄（專案單號…工程名稱）的 left 位移用同一組寬度累加，
  // 跟實際欄寬同源，撐開後也不會錯位。
  const columnWidths = useMemo(() => registerColumnWidthsPx(columns, tableBoxWidth), [columns, tableBoxWidth]);
  const registerTableWidth = columnWidths.reduce((sum, w) => sum + w, 0);
  const frozenCount = frozenRegisterColumnCount(columns);
  const frozenLeft = useMemo(() => registerFrozenLeftPx(columnWidths, frozenCount), [columnWidths, frozenCount]);
  // 表格比容器寬才真的要往右捲（還沒量到容器寬時先照舊提示，量到夠寬就收起）。
  const registerOverflows = registerTableWidth > tableBoxWidth;

  function toggleHiddenColumns(next: boolean) {
    setShowHiddenColumns(next);
    try {
      localStorage.setItem(SHOW_HIDDEN_STORAGE_KEY, next ? "1" : "0");
    } catch {
      // 無痕模式／封鎖儲存：只是這次有效，不影響畫面。
    }
  }

  /** 下載 Excel：與原「專案申請單總表」一模一樣（layout=register），依歸屬年度；全部年度時由後端依租戶時區取今年。 */
  async function exportXlsx() {
    setExporting(true);
    setError(null);
    try {
      await downloadProjectRegisterXlsx({ year: yearFilter ? Number(yearFilter) : null, includeArchived, companyId: company.companyId, companyName: company.companyName });
    } catch (err) {
      setError(err instanceof Error ? err.message : "匯出失敗");
    } finally {
      setExporting(false);
    }
  }

  return (
    <>
      {canFinance ? <Card>
        <button
          type="button"
          onClick={() => {
            setFormMounted(true);
            setFormOpen((open) => !open);
          }}
          aria-expanded={formOpen}
          aria-controls="project-application-form"
          className="flex w-full items-center justify-between gap-3 rounded-lg border border-gray-200 bg-gray-50 px-4 py-3 text-left hover:bg-gray-100"
        >
          <span className="text-base font-semibold text-gray-900">專案申請單</span>
          <span className="flex items-center gap-1 text-sm text-gray-600">
            {formOpen ? "收起" : "新增專案"}
            <svg
              aria-hidden="true"
              viewBox="0 0 20 20"
              fill="currentColor"
              className={`h-5 w-5 transition-transform ${formOpen ? "rotate-180" : ""}`}
            >
              <path fillRule="evenodd" d="M5.23 7.21a.75.75 0 011.06.02L10 11.17l3.71-3.94a.75.75 0 111.08 1.04l-4.25 4.5a.75.75 0 01-1.08 0l-4.25-4.5a.75.75 0 01.02-1.06z" clipRule="evenodd" />
            </svg>
          </span>
        </button>
        {/* 錯誤（載入、儲存設定）原本只顯示在申請單裡；收起時改顯示在這裡，免得被藏住。 */}
        {!formOpen && error && !listFailed ? <div className="mt-3"><ErrorText>{error}</ErrorText></div> : null}
        <div id="project-application-form" hidden={!formOpen} className="mt-4">
        {formMounted && <ProjectApplicationForm
          clients={clients}
          companies={companies}
          departments={depts}
          employees={emps}
          vendors={vendors}
          disciplines={disciplines}
          mainProjects={mainProjects}
          vatRate={vatRate}
          canFinance={canFinance}
          // 建案的分潤模式／獎金池欄位只給老闆；HR 建案時不送，由後端帶預設（pool_pct、無獎金池）。
          canBonus={canEditBonus}
          // 2026-10-27：各角色分潤趴數改在每個專案的申請單各自設定（原本列表頁的全公司共用卡已移除）；
          // 預填「設定 → 進階功能」的新專案起始值，看得到趴數的 HR 唯讀、不送出（後端複製起始值）；其他人整區不畫（I-1）。
          canSeeBonus={canEditBonus || (canBonus && canSeeSharePct)}
          bossConfigured={bossConfigured}
          roleShareDefaults={settings?.defaultSharePctByRole ?? null}
          saving={saving}
          apiError={error}
          onSubmit={submit}
          onCreateClient={submitNewClient}
          onVendorCreated={(vendor) => setVendors((cur) => (cur.some((v) => v.id === vendor.id) ? cur : [...cur, vendor]))}
          scopeCompanyId={company.companyId}
          onRefreshClients={async () => setClients((await listClients(undefined, { fresh: true })).clients)}
        />}
        </div>
      </Card> : null}

      <Card>
        <div className="mb-3 flex flex-wrap items-center gap-3">
          <h2 className="text-sm font-semibold text-gray-700">所有專案</h2>
          {/* 列表／看板切換（2026-12-27 Trello 式看板，欄位可自訂） */}
          <nav className="flex overflow-hidden rounded-lg border border-gray-200 text-sm">
            <span className="bg-gray-100 px-3 py-1 font-medium text-gray-800">列表</span>
            <Link href="/admin/projects/board" className="px-3 py-1 text-gray-600 hover:bg-gray-50">
              看板
            </Link>
          </nav>
          <select
            className="rounded-lg border border-gray-200 px-2 py-1 text-sm"
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value as ProjectStatus | "")}
          >
            <option value="">全部案情</option>
            {PROJECT_STATUS_ORDER.map((v) => (
              <option key={v} value={v}>{PROJECT_STATUS_LABELS[v]}</option>
            ))}
          </select>
          {/* M14：年度篩選。用的是「歸屬年度」（fiscalYear），不是編號裡的建立年。 */}
          <select
            className="rounded-lg border border-gray-200 px-2 py-1 text-sm"
            value={yearFilter}
            onChange={(e) => setYearFilter(e.target.value)}
            aria-label="歸屬年度"
          >
            <option value="">全部年度</option>
            {yearOptions.map((y) => (
              <option key={y} value={y}>{y} 年</option>
            ))}
          </select>
          <label className="flex items-center gap-1.5 text-sm text-gray-600">
            排序
            <select
              className="rounded-lg border border-gray-200 px-2 py-1 text-sm"
              value={sort}
              onChange={(e) => setSort(e.target.value as ProjectSort)}
            >
              {(Object.keys(PROJECT_SORT_LABELS) as ProjectSort[]).map((v) => (
                <option key={v} value={v}>{PROJECT_SORT_LABELS[v]}</option>
              ))}
            </select>
            <select
              className="rounded-lg border border-gray-200 px-2 py-1 text-sm"
              value={dir}
              onChange={(e) => setDir(e.target.value as SortDir)}
            >
              <option value="desc">遞減</option>
              <option value="asc">遞增</option>
            </select>
          </label>
          <label className="flex items-center gap-1.5 text-sm text-gray-600">
            <input
              type="checkbox"
              checked={includeArchived}
              onChange={(e) => setIncludeArchived(e.target.checked)}
            />
            顯示已封存
          </label>
          {canFinance ? (
            <button
              type="button"
              onClick={() => void exportXlsx()}
              disabled={exporting}
              title={
                yearFilter
                  ? `匯出 ${yearFilter} 歸屬年度的專案申請單總表（版面同原 Excel；含已封存的結案／解約案，年度總額才完整）`
                  : "匯出今年度的專案申請單總表（版面同原 Excel；含已封存的結案／解約案）；要其他年度請先選年度"
              }
              className="rounded-lg border border-gray-300 px-3 py-1 text-sm font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50"
            >
              {exporting ? "匯出中…" : "下載 Excel"}
            </button>
          ) : null}
          {/* 右上：顯示隱藏欄＋自動封存設定。 */}
          <div className="ml-auto flex flex-wrap items-center gap-3">
          <label className="flex items-center gap-1.5 text-sm text-gray-600" title="原 Excel 預設隱藏 I:N 欄">
            <input type="checkbox" checked={showHiddenColumns} onChange={(e) => toggleHiddenColumns(e.target.checked)} />
            顯示隱藏欄（已收帳款…發包）
          </label>

          {settings && (
            <div className="flex items-center gap-2 text-sm text-gray-500">
              <label className="flex items-center gap-1.5">
                <input
                  type="checkbox"
                  checked={settings.autoArchiveEnabled}
                  disabled={savingSettings}
                  onChange={(e) => saveSettings({ autoArchiveEnabled: e.target.checked })}
                />
                自動封存
              </label>
              <input
                className="w-16 rounded-lg border border-gray-200 px-2 py-1 text-sm"
                type="number"
                min="0"
                max="120"
                disabled={savingSettings || !settings.autoArchiveEnabled}
                defaultValue={settings.autoArchiveMonths}
                key={settings.autoArchiveMonths}
                onBlur={(e) => {
                  const v = Number(e.target.value);
                  if (Number.isInteger(v) && v >= 0 && v !== settings.autoArchiveMonths) {
                    saveSettings({ autoArchiveMonths: v });
                  }
                }}
              />
              <span title="暫停的專案永遠不會自動封存——收起來就真的忘了">
                個月後收起結案／解約的案子
              </span>
            </div>
          )}
          </div>
        </div>
        <CompanyHiddenNote className="mb-3">{!loading && unattributed > 0 && `另有 ${unattributed} 個專案沒有歸屬公司。`}</CompanyHiddenNote>
        {/* 筆數一眼可見（2026-12-27 業主：不往下拉會沒發現還有資料）。 */}
        {!loading && !listFailed && (
          <ListCount
            total={shown.length}
            shown={paging.shown}
            moreLabel="顯示更多"
            unit="個"
            noun="專案"
            extra={
              statusFilter
                ? [{ label: "全部案情", value: projects.length }]
                : statusCounts
            }
          >
            {registerOverflows ? <span className="text-gray-400">欄位往右捲還有更多 →</span> : null}
          </ListCount>
        )}
        {/* 上面的申請單卡只有財務看得到：其他人的錯誤顯示在這裡。 */}
        {!canFinance && error && !listFailed && !loading ? <div className="mb-3"><ErrorText>{error}</ErrorText></div> : null}
        {loading ? (
          <Empty>載入中…</Empty>
        ) : listFailed ? (
          <ErrorText>{loadError}</ErrorText>
        ) : shown.length === 0 ? (
          <Empty>{projects.length === 0 ? "尚無專案" : ofCompany.length === 0 ? "這家公司目前沒有專案" : "沒有符合條件的專案"}</Empty>
        ) : (
          /* 欄位＝「專案申請單總表」Excel（A:P＋科別）；凍結 A:E 與表頭，同原檔凍結窗格 F5。
             縱向也在這個框裡捲，表頭才黏得住（overflow-x 會讓 sticky top 失效於整頁捲動）。 */
          <div ref={setTableBox} className="overflow-x-auto rounded-lg border border-gray-300 bg-white">
            <table
              aria-label="所有專案"
              // table-fixed＋總寬恆等於各欄實際寬加總（容器寬時已把多餘寬度分進各欄）：
              // 瀏覽器沒有多餘寬度可自行攤，凍結欄的 left 位移才會跟實際欄寬對得上。
              className="table-fixed border-separate border-spacing-0 text-[13px] leading-[1.4] text-gray-900"
              style={{ width: registerTableWidth }}
            >
              <colgroup>
                {columns.map((c, i) => <col key={c.header} style={{ width: columnWidths[i] }} />)}
              </colgroup>
              <thead>
                <tr>
                  {columns.map((c, i) => (
                    <th
                      key={c.header}
                      scope="col"
                      className={`sticky top-0 whitespace-nowrap border-b border-r border-gray-200 bg-gray-50 px-1.5 py-2 text-center text-xs font-medium text-gray-600 ${i < frozenCount ? "z-30" : "z-20"}`}
                      style={i < frozenCount ? { left: frozenLeft[i] } : undefined}
                    >
                      {c.header}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {shown.slice(0, paging.shown).map((p, index) => (
                  <RegisterRow key={p.id} project={p} seq={index + 1} disciplines={registerDisciplines} columns={columns} frozenLeft={frozenLeft} frozenCount={frozenCount} onOpen={openProject} />
                ))}
              </tbody>
            </table>
          </div>
        )}
        {!loading && !listFailed && <ShowMore total={shown.length} shown={paging.shown} unit="個" onMore={paging.more} />}
        {!loading && !listFailed && paging.shown === shown.length && <ListCountFooter total={shown.length} unit="個" />}
      </Card>
    </>
  );
}
