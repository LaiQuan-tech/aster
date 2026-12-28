"use client";

import { Fragment, memo, useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { ReplacedUnpaidCard, missingBonusRate, LockedBonusDatesCard, ReplacedStageBanner } from "./_sections/ReplacedStageLock";
import dynamic from "next/dynamic";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { Button, DetailHeading, ErrorText, Empty } from "@/components/admin-ui";
import { buttonClass } from "@/components/ess-ui";
import {
  applicationSheetDraftOf,
  rebaseApplicationSheetDraft,
  type ApplicationSheetDraft,
} from "@/lib/project-application-sheet";
import { applicationSheetPlan, reportForProject, resolveSheetClient, type ProjectScopedReport, type SheetSaveContext } from "@/lib/project-application-sheet-save";
import { unsavedChangesMessage } from "@/lib/unsaved-changes";
import { useUnsavedChangesGuard } from "@/components/useUnsavedChangesGuard";
import { apiErrorMessage } from "@/lib/api-client";
import { type Department, type Employee } from "@/lib/admin-api";
import { pickableEmployees } from "@/lib/employee-status";
import { isAdminRole } from "@/lib/roles";
import { loadProjectDetailData, type ProjectDetailKeep, type ProjectDetailReuse } from "@/lib/project-detail-load";
import { type Vendor } from "@/lib/company-api";
import {
  deleteProjectDocument,
  type ProjectMember,
  type ProjectMemberRole,
  type ProjectBonusEstimateSummary,
  type ShareAdjustment,
  type ProjectDocument,
  type ProjectStatus,
  type Contract,
  type DocType,
  type OurRole,
} from "@/lib/projects-api";
import {
  updateProjectFields,
  listClients,
  listApplicationVersions,
  getApplicationVersion,
  createApplicationVersion,
  engineerDisciplinesOf,
  duplicateSubcontractWarningText,
  PROJECT_KIND_LABELS,
  type ProjectDetail,
  type ProjectAccess,
  type ProjectMoney,
  type BillingScheduleExt,
  type InstallmentInputExt,
  type SubcontractPayment,
  type Subcontract,
  type Company,
  type Client,
  type ProjectListItem,
  type ApplicationData,
  type ApplicationVersionList,
  type BillingSharesState,
  type ApplicationVersionMeta,
} from "@/lib/projects-ext-api";
import { currentVersionNo, snapshotSheetProps, versionNoLabel } from "@/lib/project-application-versions";
import { bonusSetupHint, scrollToProjectHash } from "./_sections/bonus-setup";
import { ApplicationVersionControls, OldVersionBanner } from "./_sections/ApplicationVersionControls";
import { parentProjectChoices } from "../_components/project-application-form";
import {
  humanError,
  todayKey,
  toSubRows,
  emptySubcontractsResponse,
  emptyBillingSchedule,
  type SubRow,
} from "./_sections/shared";
import { ProjectSettingsCard as ProjectSettingsCardBase } from "./_sections/ProjectSettingsCard";
import { ApplicationSheet, type ApplicationSheetSaveReport } from "./_sections/ApplicationSheet";
import { effectiveRoleSharePct } from "@/lib/project-share-calculation";
import { ContractsCard as ContractsCardBase } from "./_sections/ContractsCard";
import { BillingsCard as BillingsCardBase } from "./_sections/BillingsCard";
import { SubcontractsCard as SubcontractsCardBase } from "./_sections/SubcontractsCard";
import { StatusCard as StatusCardBase } from "./_sections/StatusCard";
import { DocumentsCard as DocumentsCardBase } from "./_sections/DocumentsCard";
import { ProjectNotebookCard } from "./_sections/ProjectNotebookCard";
import { ProjectTasksCard } from "./_sections/ProjectTasksCard";

// 首屏以下的卡片（變更歷史、獎金分潤、分潤歷程、刪除）與複製對話框改成按需載入；
// 首屏主體 ApplicationSheet 仍靜態載入。卸載重掛時用已快取的 chunk，不會重新下載。
const LineageCard = memo(dynamic(() => import("./_sections/LineageCard").then((m) => m.LineageCard)));
const DuplicateProjectDialog = dynamic(() => import("./_sections/LineageCard").then((m) => m.DuplicateProjectDialog));
const BonusShareCard = memo(dynamic(() => import("./_sections/BonusShareCard").then((m) => m.BonusShareCard)));
const AdjustmentsCard = memo(dynamic(() => import("./_sections/AdjustmentsCard").then((m) => m.AdjustmentsCard)));
const DeleteProjectCard = dynamic(() => import("./_sections/DeleteProjectCard").then((m) => m.DeleteProjectCard));

// 申請單每打一個字整頁就重算一次：下方卡片用 memo 擋掉不相干的重畫。它們的資料全部由 props 進來，
// 傳進去的 callback（load／saveProjectField／removeDoc）與資料都是穩定的參考，props 沒變＝畫面不會變。
const ProjectSettingsCard = memo(ProjectSettingsCardBase);
const StatusCard = memo(StatusCardBase);
const ContractsCard = memo(ContractsCardBase);
const BillingsCard = memo(BillingsCardBase);
const SubcontractsCard = memo(SubcontractsCardBase);
const DocumentsCard = memo(DocumentsCardBase);

/**
 * 專案詳情頁。B0 拆檔後這裡只留：資料載入、共用 state、header、各 Card 的組裝；
 * 每張 Card 的 JSX 與專屬 handler 在 ./_sections/*Card.tsx，state 與 setter 以 props 傳下去。
 */

export default function AdminProjectDetailPage() {
  const params = useParams<{ id: string }>();
  const projectId = params.id;
  const router = useRouter();
  // C2 複製為追加減／加做（對話框開關；成功後導到新案）
  const [dupOpen, setDupOpen] = useState(false);

  const [project, setProject] = useState<ProjectDetail | null>(null);
  const [access, setAccess] = useState<ProjectAccess>({ finance: true, bonus: true });
  const [money, setMoney] = useState<ProjectMoney | null>(null);
  const [members, setMembers] = useState<ProjectMember[]>([]);
  // 獎金分潤卡（2026-10-27 三卡合一）：寫入權（只有老闆）、老闆是否已指定、估算服務的專案層數字、
  // 新增一列時帶入的角色預設％（本案 share_pct_by_role；未設定退回租戶的新專案起始值）、變更原因是否必填。
  const [shareMeta, setShareMeta] = useState<{
    canEditBonus: boolean;
    bossConfigured: boolean;
    estimate: ProjectBonusEstimateSummary | null;
    bonusRatePct: number | null;
    legacyBonusPool: number | null;
    profitHidden: boolean;
    /** I-1：看不到獎金趴數。 */
    pctHidden: boolean;
    /** I-2：已有入帳且設過分潤，要改請複製新階段。 */
    shareLocked: boolean;
    reasonRequired: boolean;
    defaults: Partial<Record<ProjectMemberRole, number>>;
  }>({ canEditBonus: false, bossConfigured: true, estimate: null, bonusRatePct: null, legacyBonusPool: null, profitHidden: false, pctHidden: false, shareLocked: false, reasonRequired: true, defaults: {} });
  const [adjustments, setAdjustments] = useState<ShareAdjustment[]>([]);
  const [documents, setDocuments] = useState<ProjectDocument[]>([]);
  /**
   * 合約掃描檔與合約內容欄位只有 HR／該案 lead／經理與主辦成員看得到（會計與部門主管看不到）。
   * 後端在 documents 回應裡告知；false 時合約卡不顯示掃描檔、上傳／刪除按鈕與內容欄位。
   */
  const [canSeeContractDocs, setCanSeeContractDocs] = useState(false);
  const [contracts, setContracts] = useState<Contract[]>([]);
  /** 「母案」下拉的來源：同租戶的主案（含已封存的）。載入失敗就是空清單，不影響整頁。 */
  const [mainProjects, setMainProjects] = useState<ProjectListItem[]>([]);
  const [schedule, setSchedule] = useState<BillingScheduleExt | null>(null);
  /** 期程是整批存的，所以編輯中的狀態獨立於已存檔的 schedule。 */
  const [draft, setDraft] = useState<InstallmentInputExt[]>([]);
  const [savingSchedule, setSavingSchedule] = useState(false);
  const [depts, setDepts] = useState<Department[]>([]);
  // 全名冊（含離職）；下拉只給在職者＋既有負責人／成員（離職者標「已離職」，不會變空白）。
  const [allEmps, setEmps] = useState<Employee[]>([]);
  const emps = useMemo(
    () => pickableEmployees(allEmps, [project?.leadEmpId, ...members.map((m) => m.employeeId)]),
    [allEmps, project?.leadEmpId, members],
  );
  const [vendors, setVendors] = useState<Vendor[]>([]);
  const [companies, setCompanies] = useState<Company[]>([]);
  /**
   * W8：協力技師的科別欄位依租戶設定（`project_settings.disciplines`）動態產生，
   * 不再是寫死的電機／空調／消防三欄。
   */
  const [disciplines, setDisciplines] = useState<string[]>(() => engineerDisciplinesOf(null));
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  // 合約掃描檔共用一個隱藏 input；點哪一列的「上傳掃描檔」就把該合約 id 暫存起來
  const contractFileRef = useRef<HTMLInputElement>(null);
  const pendingContractId = useRef<string | null>(null);

  // 合約／報價單（模組四第 3 條）
  const [cDocType, setCDocType] = useState<DocType>("quotation");
  const [cOurRole, setCOurRole] = useState<OurRole>("contractor");
  const [cTitle, setCTitle] = useState("");
  const [cCounterparty, setCCounterparty] = useState("");
  const [cAmount, setCAmount] = useState("");
  const [cSignedOn, setCSignedOn] = useState("");
  const [cCopies, setCCopies] = useState("1");
  const [cContentNote, setCContentNote] = useState("");
  /** 正在編輯的合約內容欄位：合約 id → 草稿文字。放這裡的原因同下面 showContractForm（load() 會整頁重掛）。 */
  const [noteDrafts, setNoteDrafts] = useState<Record<string, string>>({});
  const [savingContract, setSavingContract] = useState(false);
  // 「＋ 新增文件」表單的展開狀態：放這裡是因為 load() 會整頁卸載重掛（見下方 `if (loading)`），
  // 放在 ContractsCard 裡送出後會被重置成收起。預設收起。
  const [showContractForm, setShowContractForm] = useState(false);

  // 案情狀態變更（模組四第 2 條）。改狀態要理由，所以不能是即存下拉。
  const [newStatus, setNewStatus] = useState<ProjectStatus | "">("");
  const [statusReason, setStatusReason] = useState("");
  const [statusEffectiveOn, setStatusEffectiveOn] = useState("");
  const [savingStatus, setSavingStatus] = useState(false);

  /**
   * 申請單表格的草稿放在頁面這層：load() 會讓下方卡片整個卸載重掛，草稿放在 ApplicationSheet 裡會被清掉。
   * sheetBaseRef＝上次載入時由專案算出的草稿，重新載入時用它判斷哪些欄位使用者動過（rebaseApplicationSheetDraft）。
   */
  const [sheetDraft, setSheetDraft] = useState<ApplicationSheetDraft | null>(null);
  const sheetBaseRef = useRef<{ projectId: string; base: ApplicationSheetDraft } | null>(null);
  /** 已存檔的副委託（申請單表格的「發包單位」區塊用；編輯中的草稿是下面的 subDraft）。 */
  const [savedSubs, setSavedSubs] = useState<Subcontract[]>([]);
  /** 客戶名冊（申請單客戶欄位的基準；跟著 load() 重抓，存完客戶欄位才比得出已存成）。 */
  const [clients, setClients] = useState<Client[]>([]);
  /**
   * 能改客戶名冊：PATCH /clients/:id 是 requireFinance（HR／會計／平台管理員＝ADMIN_ROLES），比本案 finance 窄。
   * 本案經理、主辦、部門主管在申請單上的客戶欄位維持唯讀，免得每次存檔都 403。讀不到 /me 就當不能改。
   */
  const [canEditClients, setCanEditClients] = useState(false);
  /**
   * 申請單上次儲存的結果（哪幾部分沒存成）；load() 會讓申請單重掛，所以放這層。
   * 連同所屬專案一起存：換專案（複製為追加減後導到新案等）時不把上一案的結果顯示在新案上。
   */
  const [sheetSaveStored, setSheetSaveStored] = useState<ProjectScopedReport<ApplicationSheetSaveReport> | null>(null);
  const sheetSaveReport = reportForProject(sheetSaveStored, projectId);
  /** 申請單版本（2026-11-10）：null＝讀不到或 migration 未套用（隱藏版本 UI）。 */
  const [versionList, setVersionList] = useState<ApplicationVersionList | null>(null);
  /** 正在檢視的舊版（唯讀快照）；null＝目前版（即時資料）。 */
  const [viewingVersion, setViewingVersion] = useState<(ApplicationVersionMeta & { snapshot: ApplicationData; profit: boolean; projectId: string }) | null>(null);
  const [versionError, setVersionError] = useState<string | null>(null);
  /** 每期款獎金分潤（2026-11-11）：null＝看不到（無權限）、讀不到或 migration 未套用＝不畫兩欄。 */
  const [billingShares, setBillingShares] = useState<BillingSharesState | null>(null);

  // 開票／收款的小表單（模組五）
  const [invoiceFormId, setInvoiceFormId] = useState<string | null>(null);
  const [invoiceNo, setInvoiceNo] = useState("");
  const [invoicedOn, setInvoicedOn] = useState(todayKey());
  const [receiveFormId, setReceiveFormId] = useState<string | null>(null);
  const [receivedOn, setReceivedOn] = useState(todayKey());
  const [receivedAmount, setReceivedAmount] = useState("");

  // 副委託與協力技師（模組五）
  const [subDraft, setSubDraft] = useState<SubRow[]>([]);
  /** migration 0089 是否已套用（未套用時副委託卡不開放「事務所」與代扣日期／發票欄）。 */
  const [firmSupported, setFirmSupported] = useState(true);
  const [originalSubIds, setOriginalSubIds] = useState<string[]>([]);
  const [savingSubs, setSavingSubs] = useState(false);
  const [subsSavedAt, setSubsSavedAt] = useState<number | null>(null);
  const [expandedSub, setExpandedSub] = useState<string | null>(null);
  const [paymentsDraft, setPaymentsDraft] = useState<Record<string, SubcontractPayment[]>>({});
  const [originalPayments, setOriginalPayments] = useState<Record<string, SubcontractPayment[]>>({});
  const [savingPayments, setSavingPayments] = useState<string | null>(null);

  /** 畫面上的資料是哪個 projectId 載入的（換專案時整頁換成「載入中」；同一案存檔後重抓則留著舊畫面）。 */
  const [loadedFor, setLoadedFor] = useState<string | null>(null);
  /** 最近一次載入結束（成功或失敗）的 projectId；跟網址不同＝這一案還在載。 */
  const [settledFor, setSettledFor] = useState<string | null>(null);
  /** 每次載入結束 +1：下方卡片重掛，卡片自己的暫存照舊回到新資料（以前是載入期間整頁卸載達到同樣效果）。 */
  const [contentVersion, setContentVersion] = useState(0);
  /** 這一案重新載入失敗的訊息：畫面仍是更新前的資料，一定要講明。 */
  const [reloadError, setReloadError] = useState<string | null>(null);
  const loadSeq = useRef(0);
  const projectIdRef = useRef(projectId);
  projectIdRef.current = projectId;
  const loadedForRef = useRef<string | null>(null);
  /** 存檔後重抓時沿用的公司／設定／/me（lib/project-detail-load.ts）；換專案就重抓。 */
  const reuseRef = useRef<ProjectDetailReuse | null>(null);

  /** 目前畫面上那份載入結果；只改專案欄位時沿用不受影響的部分。重抓一開始就清掉，成功才放回（沒讀完或失敗＝下次整份重抓）。 */
  const keepRef = useRef<ProjectDetailKeep | null>(null);

  const load = useCallback(async (opts?: { fieldsOnly?: boolean }) => {
    if (projectIdRef.current !== projectId) return; // 存檔途中已切到別的專案：不要用舊的那案蓋掉
    const seq = ++loadSeq.current;
    const sameProject = loadedForRef.current === projectId;
    const keep = keepRef.current;
    keepRef.current = null;
    setLoading(true);
    setError(null);
    setReloadError(null);
    try {
      const res = await loadProjectDetailData(projectId, {
        emptySchedule: emptyBillingSchedule,
        emptySubcontracts: emptySubcontractsResponse,
        reuse: sameProject ? reuseRef.current : null,
        ...(sameProject && opts?.fieldsOnly === true && keep ? { keep } : {}),
      });
      if (seq !== loadSeq.current) return;
      keepRef.current = res;
      reuseRef.current = res.reuse;
      const {
        detail, members: m, adjustments: adj, documents: docs, contracts: contractsForAccess, schedule: bs, subcontracts: subs,
        departments: d, employees: e, vendors: ven, companies: comp, settings: p3, mains, clients: cl, me, versions: vers, shares,
      } = res;
      const sharesView = shares && shares.available ? shares : null;
      const clientsEditable = isAdminRole(me?.role);
      const disciplineList = engineerDisciplinesOf(p3?.settings.disciplines ?? null);
      setDisciplines(disciplineList);
      // 申請單草稿：沒動過的欄位換成新值、動過的保留；疊完若已跟專案一致（例如剛存好）就整份換新。
      const newBase = applicationSheetDraftOf(detail.project, disciplineList);
      const oldBase = sheetBaseRef.current?.projectId === detail.project.id ? sheetBaseRef.current.base : null;
      sheetBaseRef.current = { projectId: detail.project.id, base: newBase };
      setSheetDraft((prev) => {
        if (!prev || !oldBase) return newBase;
        const rebased = rebaseApplicationSheetDraft(oldBase, newBase, prev);
        const pending = applicationSheetPlan(
          {
            project: detail.project,
            canFinance: detail.access.finance,
            canEditClient: clientsEditable,
            disciplines: disciplineList,
            client: resolveSheetClient(cl.clients, detail.project, rebased.clientId),
            money: detail.money,
            contracts: contractsForAccess,
            billings: bs.installments,
            subcontracts: subs.subcontracts,
            vendors: ven.vendors,
            billingShares: sharesView,
          },
          rebased,
        );
        return pending.dirtyCount === 0 ? newBase : rebased;
      });
      setClients(cl.clients);
      setVersionList(vers && vers.available ? vers : null);
      setBillingShares(sharesView);
      setViewingVersion((prev) => (prev && prev.projectId === detail.project.id ? prev : null));
      setCanEditClients(clientsEditable);
      setProject(detail.project);
      setAccess(detail.access);
      setMoney(detail.money);
      setContracts(contractsForAccess);
      setSchedule(bs);
      setDraft(
        bs.installments.map((i) => ({
          id: i.id,
          installmentNo: i.installmentNo,
          kind: i.kind,
          percentage: i.percentage,
          milestone: i.milestone,
          plannedOn: i.plannedOn,
          overrideAmount: i.overrideAmount,
          overrideReason: i.overrideReason,
          note: i.note,
        })),
      );
      setSavedSubs(subs.subcontracts);
      setFirmSupported(subs.features?.firmInvoice !== false);
      const subRows = toSubRows(subs.subcontracts);
      setSubDraft(subRows);
      setOriginalSubIds(subRows.map((r) => r.id).filter((x): x is string => !!x));
      setPaymentsDraft(Object.fromEntries(subRows.filter((r) => r.id).map((r) => [r.id as string, r.payments ?? []])));
      setOriginalPayments(Object.fromEntries(subRows.filter((r) => r.id).map((r) => [r.id as string, r.payments ?? []])));
      setMembers(m.members);
      setShareMeta({
        canEditBonus: m.canEditBonus ?? detail.access.editBonus ?? false,
        bossConfigured: m.bossConfigured ?? detail.access.bossConfigured ?? true,
        estimate: m.bonusEstimate ?? null,
        bonusRatePct: m.bonusRatePct ?? detail.project.bonusRatePct ?? null,
        legacyBonusPool: m.bonusEstimate?.basis === "legacy_pool" ? m.bonusPool : null,
        // 專案毛利只有老闆／platform_admin／授權 HR 看得到（canSeeProfit）；其他人不在本機推算獎金總額。
        profitHidden: m.canSeeProfit === false,
        pctHidden: m.canSeeSharePct === false,
        shareLocked: m.shareLocked === true,
        // 舊版後端沒有這個鍵 → 保守視為必填。
        reasonRequired: m.reasonRequired ?? true,
        defaults: effectiveRoleSharePct(
          detail.project.sharePctByRole,
          (p3?.settings.defaultSharePctByRole ?? null) as Partial<Record<ProjectMemberRole, number>> | null,
        ),
      });
      setAdjustments(adj.adjustments);
      setDocuments(docs.documents);
      setCanSeeContractDocs(docs.canSeeContractDocs);
      setMainProjects(mains.projects);
      setDepts(d.departments);
      setEmps(e.employees);
      setVendors(ven.vendors);
      setCompanies(comp.companies);
      loadedForRef.current = projectId;
      setLoadedFor(projectId);
    } catch (err) {
      if (seq !== loadSeq.current) return;
      const message = err instanceof Error ? err.message : "載入失敗";
      setError(message);
      if (sameProject) setReloadError(message);
    }
    setSettledFor(projectId);
    setContentVersion((v) => v + 1);
    setLoading(false);
  }, [projectId]);

  useEffect(() => {
    void load();
  }, [load]);

  // 從獎金待補清單點過來（#project-…）：內容載入後才有那一區；下方卡片按需載入會推移版面，稍後再對一次。
  const shownProjectId = loadedFor === projectId ? projectId : null;
  useEffect(() => {
    const hash = shownProjectId && typeof window !== "undefined" ? (window.location?.hash ?? "") : "";
    if (!hash || !scrollToProjectHash(hash)) return;
    const timer = setTimeout(() => scrollToProjectHash(hash), 500);
    return () => clearTimeout(timer);
  }, [shownProjectId]);

  const canFinance = access.finance;

  async function viewVersion(no: number | null) {
    setVersionError(null);
    if (no === null) {
      setViewingVersion(null);
      return;
    }
    try {
      const res = await getApplicationVersion(projectId, no);
      setViewingVersion({ ...res.version, projectId, profit: res.access.profit });
    } catch {
      setVersionError(`讀不到${versionNoLabel(no)}，請稍後再試`);
    }
  }

  async function createVersion(note: string | null) {
    await createApplicationVersion(projectId, note);
    const next = await listApplicationVersions(projectId);
    setVersionList(next.available ? next : null);
    if (keepRef.current) keepRef.current = { ...keepRef.current, versions: next };
  }
  /** W4：分潤區（獎金池／成員趴數／異動史）。會計有 finance 但沒有 bonus。 */
  const canBonus = access.bonus;

  const savedProjectId = project?.id;
  const saveProjectField = useCallback(async (patch: Parameters<typeof updateProjectFields>[1]) => {
    if (!savedProjectId) return;
    setError(null);
    try {
      await updateProjectFields(savedProjectId, patch);
      await load({ fieldsOnly: true });
    } catch (err) {
      setError(humanError(err, "更新失敗"));
    }
  }, [savedProjectId, load]);

  // 掃描檔跟著合約列顯示，專案文件區只列專案層級的；作廢合約的掃描檔會退回專案文件區（帶標記），不會消失。
  const { scansByContract, projectLevelDocs } = useMemo(() => {
    const activeContractIds = new Set(contracts.map((c) => c.id));
    const scansByContract = new Map<string, ProjectDocument[]>();
    const projectLevelDocs: ProjectDocument[] = [];
    for (const doc of documents) {
      if (doc.contractId && activeContractIds.has(doc.contractId)) {
        const list = scansByContract.get(doc.contractId) ?? [];
        list.push(doc);
        scansByContract.set(doc.contractId, list);
      } else {
        projectLevelDocs.push(doc);
      }
    }
    return { scansByContract, projectLevelDocs };
  }, [contracts, documents]);
  const parentChoices = useMemo(
    () => (project ? parentProjectChoices(mainProjects, project.id, project.parentProjectId) : []),
    [mainProjects, project],
  );

  const removeDoc = useCallback(async (doc: ProjectDocument) => {
    if (!confirm(`確定刪除文件「${doc.fileName}」？\n刪除後檔案仍會保留，可在「專案文件」下方的「已刪除的檔案」還原。`)) return;
    setError(null);
    try {
      await deleteProjectDocument(projectId, doc.id);
      await load();
    } catch (err) {
      setError(apiErrorMessage(err, "刪除失敗"));
    }
  }, [projectId, load]);

  // 申請單未儲存的欄位數（含客戶名冊、合約、付款階段、發包單位格子）：離開頁面（連結、上一頁、關分頁）前提醒。
  // 只跟下列資料有關：改別張卡片（開票表單、合約草稿…）時不必重算整份存檔計畫。
  const sheetDirtyCount = useMemo(() => {
    if (!project || !sheetDraft) return 0;
    const context: SheetSaveContext = {
      project,
      canFinance,
      canEditClient: canEditClients,
      disciplines,
      client: resolveSheetClient(clients, project, sheetDraft.clientId),
      money,
      contracts,
      billings: schedule?.installments ?? [],
      subcontracts: savedSubs,
      vendors,
      billingShares,
    };
    return applicationSheetPlan(context, sheetDraft).dirtyCount;
  }, [project, sheetDraft, canFinance, canEditClients, disciplines, clients, money, contracts, schedule, savedSubs, vendors, billingShares]);
  useUnsavedChangesGuard(sheetDirtyCount > 0, unsavedChangesMessage(sheetDirtyCount));

  // 第一次載入或換專案：整頁「載入中」。同一案存檔後重抓：留著目前畫面，新資料到了再換（期間鎖住不能操作，見下方 inert）。
  if (settledFor !== projectId) return <Empty>載入中…</Empty>;
  if (!project || loadedFor !== projectId) return <ErrorText>{error ?? "找不到專案"}</ErrorText>;

  const rateWarned = canBonus && !project.locked && missingBonusRate({ kind: project.kind, shareMode: project.shareMode, ...shareMeta });
  const setupHint =
    canBonus && !project.locked && !project.archivedAt && !project.reservedAt
      ? bonusSetupHint({
          shareMode: project.shareMode,
          contractAmount: shareMeta.estimate?.contractTotal ?? money?.amountUntaxed ?? null,
          bonusRatePct: shareMeta.bonusRatePct,
          legacyBonusPool: shareMeta.legacyBonusPool,
          profitHidden: shareMeta.profitHidden,
          memberCount: members.length,
          usesBillingBonus: !!billingShares?.billings.some((b) => b.shares.length > 0 || (b.bonusAmount ?? 0) > 0),
          rateAlreadyWarned: rateWarned,
        })
      : null;
  const headerDesc = project.kind !== "main" ? `類型：${PROJECT_KIND_LABELS[project.kind]}` : "";

  return (
    // 重抓期間 inert：不能打字、不能按（同以前整頁卸載時），免得這段時間的輸入被新資料蓋掉，或對著舊金額再存一次。
    // space-y 同後台頁框的 <main>，版面不變。
    <div className={`space-y-4 md:space-y-6 ${loading ? "opacity-60" : ""}`} inert={loading} aria-busy={loading}>
      {reloadError && !loading && (
        <div role="alert" className="flex flex-wrap items-center gap-3 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
          <span>重新載入失敗（{reloadError}），以下仍是更新前的資料，請以重新載入後的內容為準。</span>
          <Button variant="secondary" size="sm" onClick={() => void load()}>
            重新載入
          </Button>
        </div>
      )}
      <Fragment key={contentVersion}>
      {/* 頁首動作：一律次要外框按鈕、大小一致，手機自動換行（DetailHeading 已 flex-wrap）。 */}
      <DetailHeading title={project.name} desc={headerDesc || undefined}>
        {canBonus && (
          <Link href="/admin/bonus-sheet" className={buttonClass("secondary", "sm")}>
            追蹤獎金撥款
          </Link>
        )}
        {canFinance && (
          <Link href={`/admin/disbursements/pivot?year=${project.fiscalYear ?? new Date().getFullYear()}&groupBy=project`} className={buttonClass("secondary", "sm")}>
            查看年度專案放款
          </Link>
        )}
        {canFinance && !project.reservedAt && project.replacedByProjectId && (
          <Link href={`/admin/projects/${project.replacedByProjectId}`} className={buttonClass("secondary", "sm")} data-testid="go-new-stage">
            前往新階段
          </Link>
        )}
        {canFinance && !project.reservedAt && !project.replacedByProjectId && (
          <Button variant="secondary" size="sm" onClick={() => setDupOpen(true)} data-testid="duplicate-project-button">
            複製為追加減／加做
          </Button>
        )}
        {(canBonus || shareMeta.canEditBonus) && (
          <a href="#project-bonus" className={buttonClass("secondary", "sm")}>
            團隊分潤
          </a>
        )}
        {canFinance && (
          <a href="#project-notebook" className={buttonClass("secondary", "sm")}>
            專案筆記本
          </a>
        )}
        <Link href={`/admin/projects/${project.id}/application`} className={buttonClass("secondary", "sm")}>
          列印申請單
        </Link>
      </DetailHeading>

      {/* C2 複製對話框：成功後導到新案（同一個 page 元件換 id 重新 load） */}
      <DuplicateProjectDialog
        open={dupOpen}
        project={project}
        onClose={() => setDupOpen(false)}
        onDone={(res) => {
          setDupOpen(false);
          const warn = duplicateSubcontractWarningText(res);
          if (warn) window.alert(`已複製新案。\n${warn}`);
          router.push(`/admin/projects/${res.project.id}`);
        }}
      />

      {project.locked && <ReplacedStageBanner replacedByProjectId={project.replacedByProjectId ?? null} />}
      {(canBonus || shareMeta.canEditBonus) && <ReplacedUnpaidCard projectId={project.id} />}
      {rateWarned && (
        <p role="status" data-testid="missing-bonus-rate" className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          尚未設定獎金比例：這個新階段入帳不會計算季獎金，請老闆在下方「獎金分潤」設定（只發每期款獎金的案子可不設）。
        </p>
      )}

      {/* ⓪ 專案筆記本（2026-12-27）：合約／數字／撥款／分潤歷程／記事集中一卡，一頁看完本案全部歷程。 */}
      {canFinance && <ProjectNotebookCard projectId={project.id} />}
      <ProjectTasksCard projectId={project.id} />

      {/* ① 專案申請單（版面照公司 Word 申請單；格子內直接編輯，只送有變的欄位） */}
      {versionError && <ErrorText>{versionError}</ErrorText>}
      {viewingVersion ? (
        <ApplicationSheet
          {...snapshotSheetProps(viewingVersion.snapshot)}
          readOnly
          canFinance={canFinance}
          showProfit={viewingVersion.profit}
          contracts={[]}
          companies={[]}
          vendors={vendors}
          versionLabel={versionNoLabel(viewingVersion.versionNo)}
          versionControls={
            versionList ? (
              <ApplicationVersionControls versions={versionList.versions} selected={viewingVersion.versionNo} onSelect={viewVersion} onCreate={createVersion} canCreate={false} dirty={false} />
            ) : undefined
          }
          banner={<OldVersionBanner projectId={projectId} version={viewingVersion} onBack={() => viewVersion(null)} />}
        />
      ) : sheetDraft && (
      <ApplicationSheet
        versionLabel={versionList ? versionNoLabel(currentVersionNo(versionList.versions)) : undefined}
        versionControls={
          versionList
            ? ({ dirty }: { dirty: boolean }) => (
                <ApplicationVersionControls versions={versionList.versions} selected={null} onSelect={viewVersion} onCreate={createVersion} canCreate={canFinance} dirty={dirty} />
              )
            : undefined
        }
        draft={sheetDraft}
        onDraftChange={setSheetDraft as Dispatch<SetStateAction<ApplicationSheetDraft>>}
        project={project}
        readOnly={!!project.locked}
        canFinance={canFinance}
        showProfit={access.profit !== false}
        money={money}
        billings={schedule?.installments ?? []}
        subcontracts={savedSubs}
        contracts={contracts}
        companies={companies}
        vendors={vendors}
        disciplines={disciplines}
        clients={clients}
        onRefreshClients={async () => {
          const next = await listClients(undefined, { fresh: true });
          setClients(next.clients);
          if (keepRef.current) keepRef.current = { ...keepRef.current, clients: next };
        }}
        canEditClients={canEditClients}
        saveReport={sheetSaveReport}
        reloadState={loading ? "loading" : reloadError ? "failed" : null}
        onSaveReport={(report) => setSheetSaveStored(report ? { projectId, report } : null)}
        load={load}
        billingShares={billingShares}
        shareEmployees={emps}
      />
      )}

      {project.locked && billingShares && (
        <LockedBonusDatesCard projectId={projectId} shares={billingShares} billings={schedule?.installments ?? []} load={load} />
      )}

      {/* ② 申請單上沒有、系統要的設定：母案／部門／負責人／年度／預定起迄日 */}
      <ProjectSettingsCard
        project={project} depts={depts} emps={emps}
        parentChoices={parentChoices}
        canEdit={canFinance}
        saveProjectField={saveProjectField} error={error}
      />

      {/* 案情狀態（模組四第 2 條）。與封存是兩軸。 */}
      <StatusCard
        project={project}
        newStatus={newStatus} setNewStatus={setNewStatus}
        statusReason={statusReason} setStatusReason={setStatusReason}
        statusEffectiveOn={statusEffectiveOn} setStatusEffectiveOn={setStatusEffectiveOn}
        savingStatus={savingStatus} setSavingStatus={setSavingStatus}
        saveProjectField={saveProjectField}
        error={error} setError={setError} load={load}
        canUnlock={shareMeta.canEditBonus}
      />

      {/* 合約與報價單（模組四第 3 條）：申請單「訂單」「銷售金額」的來源。文件類型決定課不課印花稅。 */}
      {canFinance && (
        <div id="project-contracts" className="scroll-mt-20">
          <ContractsCard
            projectId={projectId} project={project} contracts={contracts} scansByContract={scansByContract}
            cDocType={cDocType} setCDocType={setCDocType}
            cOurRole={cOurRole} setCOurRole={setCOurRole}
            cTitle={cTitle} setCTitle={setCTitle}
            cCounterparty={cCounterparty} setCCounterparty={setCCounterparty}
            cAmount={cAmount} setCAmount={setCAmount}
            cSignedOn={cSignedOn} setCSignedOn={setCSignedOn}
            cCopies={cCopies} setCCopies={setCCopies}
            cContentNote={cContentNote} setCContentNote={setCContentNote}
            noteDrafts={noteDrafts} setNoteDrafts={setNoteDrafts}
            canSeeContractDocs={canSeeContractDocs}
            savingContract={savingContract} setSavingContract={setSavingContract}
            showAddForm={showContractForm} setShowAddForm={setShowContractForm}
            contractFileRef={contractFileRef} pendingContractId={pendingContractId}
            removeDoc={removeDoc}
            error={error} setError={setError} load={load}
          />
        </div>
      )}

      {/* 請款期程（模組四第 4 條）＋ P3 開票／收款：申請單「付款階段」以外的動作（請款／開票／入帳／人工指定金額）。
          後端讀寫都要 finance，跟其他財務卡一樣只對 canFinance 顯示。 */}
      {canFinance && (
      <div id="project-billings" className="scroll-mt-20">
        <BillingsCard
          projectId={projectId}
          schedule={schedule} setSchedule={setSchedule}
          draft={draft} setDraft={setDraft}
          savingSchedule={savingSchedule} setSavingSchedule={setSavingSchedule}
          invoiceFormId={invoiceFormId} setInvoiceFormId={setInvoiceFormId}
          invoiceNo={invoiceNo} setInvoiceNo={setInvoiceNo}
          invoicedOn={invoicedOn} setInvoicedOn={setInvoicedOn}
          receiveFormId={receiveFormId} setReceiveFormId={setReceiveFormId}
          receivedOn={receivedOn} setReceivedOn={setReceivedOn}
          receivedAmount={receivedAmount} setReceivedAmount={setReceivedAmount}
          error={error} setError={setError} load={load}
          money={money}
          projectLocked={!!project.locked}
        />
      </div>
      )}

      {/* 副委託與協力技師（模組五）：申請單「發包單位」的來源；期款與放款連動也在這裡。 */}
      {canFinance && (
        <div id="project-subcontracts" className="scroll-mt-20">
          <SubcontractsCard
            projectId={projectId}
            subDraft={subDraft} setSubDraft={setSubDraft}
            originalSubIds={originalSubIds} setOriginalSubIds={setOriginalSubIds}
            savingSubs={savingSubs} setSavingSubs={setSavingSubs}
            subsSavedAt={subsSavedAt} setSubsSavedAt={setSubsSavedAt}
            expandedSub={expandedSub} setExpandedSub={setExpandedSub}
            paymentsDraft={paymentsDraft} setPaymentsDraft={setPaymentsDraft}
            originalPayments={originalPayments} setOriginalPayments={setOriginalPayments}
            savingPayments={savingPayments} setSavingPayments={setSavingPayments}
            companies={companies}
            canOpenDisbursement={canEditClients}
            projectLocked={!!project.locked}
            firmSupported={firmSupported}
            error={error} setError={setError} load={load}
          />
        </div>
      )}

      {/* 文件（知識庫） */}
      <DocumentsCard projectId={projectId} fileRef={fileRef} projectLevelDocs={projectLevelDocs} canSeeContractDocs={canSeeContractDocs} removeDoc={removeDoc} setError={setError} load={load} />

      {/* C2 變更歷史：根案 → -1 → -2…，本案高亮、封存案灰字＋理由 */}
      <LineageCard projectId={projectId} canDuplicate={canFinance && !project.reservedAt} />

      {/* ③ 最下方：獎金分潤（2026-10-27 業主要求三卡合一：獎金比例＋每列 角色｜員工｜％）。
          沒有分潤權限的人（會計）只看到唯讀成員名單（角色＋姓名）。 */}
      <div id="project-bonus" className="scroll-mt-20 space-y-2">
      {setupHint && <p className="px-1 text-xs text-gray-500" data-testid="bonus-setup-hint">{setupHint}</p>}
      <BonusShareCard
        projectId={projectId} shareMode={project.shareMode} members={members} emps={emps}
        canBonus={canBonus} locked={!!project.locked} canEditBonus={shareMeta.canEditBonus && !project.locked} bossConfigured={shareMeta.bossConfigured}
        defaultSharePctByRole={shareMeta.defaults}
        // 合約額優先用估算服務的口徑（與獎金引擎同一個合約總額，含追加減）；沒有才退回金額卡。
        contractAmount={shareMeta.estimate?.contractTotal ?? money?.amountUntaxed ?? null}
        estimate={shareMeta.estimate} bonusRatePct={shareMeta.bonusRatePct} legacyBonusPool={shareMeta.legacyBonusPool}
        profitHidden={shareMeta.profitHidden} pctHidden={shareMeta.pctHidden} shareLocked={shareMeta.shareLocked} reasonRequired={shareMeta.reasonRequired}
        setError={setError} load={load}
      />
      </div>
      {/* 分潤版本歷程：放在分潤卡下方、預設收起，只給看得到分潤的人。 */}
      {canBonus && <AdjustmentsCard adjustments={adjustments} />}
      {/* 危險操作：刪除打錯（key 錯）的空殼專案（2026-11-12）。只給老闆／platform_admin，放在最底下避免誤按。 */}
      {access.deleteProject && (
        <DeleteProjectCard project={project} onDeleted={() => router.push("/admin/projects")} />
      )}
      {/* 未儲存提醒列是 fixed 在底部，留出空間免得蓋住最下面的成員分潤。 */}
      {sheetDirtyCount > 0 && <div aria-hidden="true" className="h-16" />}
      </Fragment>
    </div>
  );
}
