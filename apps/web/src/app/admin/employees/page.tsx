"use client";

import { useSubmitOnce } from "@/lib/use-submit-once";
import { apiErrorMessage } from "@/lib/api-client";
import { companySearchOptions, departmentOptionsOf } from "@/lib/entity-options";
import { SearchableSelect } from "@/components/SearchableSelect";
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { StickyTableScroll } from "@/components/StickyTableScroll";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Button, Card, Empty, ErrorText, PrimaryButton, Segmented, inputCls, labelCls, useToast } from "@/components/admin-ui";
import { ActionMenu } from "@/components/ActionMenu";
import { BatchImportButton } from "@/components/BatchImport";
import { CollapsibleCard } from "@/components/CollapsibleCard";
import {
  assignEmployeesCompany,
  addEmployeeCertification,
  addEmployeeEducation,
  addEmployeeJobHistory,
  addEmployeeWorkHistory,
  deleteEmployeeCertification,
  deleteEmployeeCertificationAttachment,
  deleteEmployeeEducation,
  deleteEmployeeEducationAttachment,
  deleteEmployeeProfilePhoto,
  deleteEmployeeWorkHistory,
  getDepartments,
  getShifts,
  type Shift,
  getEmployeeProfile,
  getEmployeesWithProfile,
  getCandidates,
  getJobRequisitions,
  getOffers,
  inviteEmployee,
  saveEmployeeProfile,
  uploadEmployeeCertificationAttachment,
  uploadEmployeeEducationAttachment,
  uploadEmployeeProfilePhoto,
  type Department,
  type EmployeeWithProfile,
  type ProfileAggregate,
} from "@/lib/admin-api";
import {
  bulkInviteEmployees,
  toInviteCsv,
  type BulkInviteResult,
} from "@/lib/auth-api";
import { employeeActionsFor } from "@/lib/employee-actions";
import { employeeDetailHref, employeeStatusLabel } from "@/lib/employee-edit";
import { describeEmployeeError, describeInviteRowError } from "@/lib/employee-errors";
import {
  approveProfileChange,
  listProfileChangeRequests,
  rejectProfileChange,
  type ProfileChangeRequest,
} from "@/lib/people-extras-api";
import { isBulkInviteResult } from "@/lib/import-view";
import { listCompanies, type Company } from "@/lib/projects-ext-api";
import { setCompanyScope, useCompanyScope, useOnCompanyChange } from "@/lib/company-scope";
import { fetchPage, peekPage } from "@/lib/page-cache";
import { CompanyHiddenNote } from "@/components/CompanySwitcher";
import {
  UNASSIGNED_FILTER,
  companyLabel,
  filterByCompany,
  toggleAllVisible,
  toggleSelected,
} from "@/lib/employee-company";
import {
  EMPLOYMENT_STATUS_FILTERS,
  countTerminated,
  filterByEmploymentStatus,
  parseStatusFilter,
  searchEmployees,
  terminatedLabel,
  type EmploymentStatusFilter,
} from "@/lib/employee-status";
import { EMPLOYMENT_TYPES as EMPLOYMENT_TYPE_VALUES, EMPLOYMENT_TYPE_LABELS } from "@/lib/ess-tabs";
import { getBrandingCached, getMeCached, peekMeCached } from "@/lib/ess-state";
import {
  CREDENTIALS_LOCKED_NOTE,
  PLATFORM_ADMIN_ASSIGN_NOTE,
  canAssignPlatformAdmin,
  credentialsLockedFor,
  privilegePolicyOf,
  roleOptionsFor,
  type PrivilegePolicy,
  type PrivilegeViewer,
} from "@/lib/privileged-accounts";
import { isAdminRole, isHrRole } from "@/lib/roles";
import { useSession } from "@/lib/use-session";
import { useEmployeeAccountActions } from "./_components/useEmployeeAccountActions";
import { IncompleteSalaryNotice } from "./_components/IncompleteSalaryNotice";
import { Disclosure, LinkButton } from "./_components/payroll-ui";
import { suggestEmpNo } from "@/lib/employee-autofill";
import { formatMoney } from "@/lib/money";
import { mydataSaveBody, mydataValuesFrom, visibleMydataFields, withMydataChange, type MyDataValues } from "@/lib/mydata-fields";
import { convertedEmployee, draftFromOffer, isLikelyConverted, sameNameEmployees } from "@/lib/offer-to-employee";
import { hasValue } from "@/lib/visible-columns";

const ROLES: { value: string; label: string }[] = [
  { value: "employee", label: "一般員工" },
  { value: "manager", label: "主管" },
  // W4：會計可進後台，但只看得到專案與財務／報銷／預支／出勤月表／人員基本資料，
  // 薪資作業、薪資單、獎金批次與分潤趴數一律看不到（守門在 API 的 requireFinance）。
  { value: "accountant", label: "會計" },
  { value: "general_affairs", label: "總務行政" },
  { value: "hr_admin", label: "HR" },
];

/**
 * 身分類別下拉與列表顯示共用 lib/ess-tabs.ts 的 EMPLOYMENT_TYPES／EMPLOYMENT_TYPE_LABELS
 * （值域四種不變；`parttime` 的標籤是「工讀／兼職（時薪）」——2026-09-23 正式站驗收發現
 * 這裡的下拉還寫死「兼職」，客戶找不到「工讀」）。
 */
const EMPLOYMENT_TYPES: { value: string; label: string }[] = EMPLOYMENT_TYPE_VALUES.map((value) => ({
  value,
  label: EMPLOYMENT_TYPE_LABELS[value],
}));

/**
 * 資料異動待審（W6）。租戶在「模組設定 → 表單參數」打開
 * `myDataRequiresApproval` 後，員工在 ESS 改自己的資料不會直接落庫，而是排在
 * 這裡等 HR 核准。**沒有待審就整張不顯示**——這是一張只有在有事時才該出現的卡。
 */
function ProfileChangeQueue({ onApplied }: { onApplied: () => void }) {
  const toast = useToast();
  const [rows, setRows] = useState<ProfileChangeRequest[]>([]);
  const [busyId, setBusyId] = useState<string | null>(null);

  const reload = useCallback(() => {
    listProfileChangeRequests("pending")
      .then((r) => setRows(r.requests))
      .catch(() => setRows([])); // 表還沒建（migration 0050 未套）就當作沒有待審
  }, []);

  useEffect(() => {
    reload();
  }, [reload]);

  async function decide(row: ProfileChangeRequest, approve: boolean) {
    let reason = "";
    if (!approve) {
      const input = window.prompt(`退回 ${row.employeeName ?? "員工"} 的資料異動。請輸入理由（必填）：`);
      if (input === null) return;
      if (!input.trim()) {
        toast.show("退回理由為必填", "error");
        return;
      }
      reason = input.trim();
    }
    setBusyId(row.id);
    try {
      if (approve) {
        await approveProfileChange(row.id);
        toast.show("已核准並套用", "success");
        onApplied();
      } else {
        await rejectProfileChange(row.id, reason);
        toast.show("已退回", "success");
      }
      reload();
    } catch (err) {
      toast.show(apiErrorMessage(err, "處理失敗"), "error");
    } finally {
      setBusyId(null);
    }
  }

  if (rows.length === 0) return null;

  return (
    <Card>
      <h2 className="mb-1 text-sm font-medium text-gray-500">資料異動待審（{rows.length}）</h2>
      <p className="mb-3 text-xs text-gray-400">員工在「我的資料」送出的修改，核准後才會寫進人事資料。</p>
      <ul className="divide-y divide-gray-100">
        {rows.map((row) => (
          <li key={row.id} className="flex flex-wrap items-start justify-between gap-3 py-3">
            <div className="min-w-0 flex-1">
              <p className="font-medium text-gray-800">{row.employeeName ?? row.employee_id.slice(0, 8)}</p>
              <ul className="mt-1 space-y-0.5 text-sm text-gray-600">
                {row.fields.map((field) => (
                  <li key={field.column}>
                    {field.label}：
                    <span className="text-gray-400">{String(field.from ?? "（空）")}</span>
                    <span className="mx-1">→</span>
                    <span className="text-gray-900">{String(field.to ?? "（清空）")}</span>
                  </li>
                ))}
              </ul>
              <p className="mt-1 text-xs text-gray-400">{new Date(row.created_at).toLocaleString("zh-TW")}</p>
            </div>
            <div className="flex shrink-0 gap-2">
              <Button size="sm" onClick={() => void decide(row, true)} loading={busyId === row.id}>
                核准
              </Button>
              <Button
                size="sm"
                variant="secondary"
                onClick={() => void decide(row, false)}
                disabled={busyId === row.id}
              >
                退回
              </Button>
            </div>
          </li>
        ))}
      </ul>
    </Card>
  );
}

function roleLabel(role: string): string {
  // platform_admin 不在下拉的固定清單裡（只有 platform_admin 能指派，選項由 roleOptionsFor 依登入者補上），列表仍要顯示中文。
  if (role === "platform_admin") return "平台管理員（老闆）";
  return ROLES.find((item) => item.value === role)?.label ?? role;
}

/** 角色徽章的滑鼠提示：這個角色能做什麼。 */
const ROLE_HINT: Record<string, string> = {
  employee: "一般員工：只用員工端（打卡、請假、報銷），不能進後台",
  manager: "主管：員工端＋簽核所轄部門的申請，不能進後台",
  accountant: "會計：可進後台看專案與財務、報銷、預支、出勤月表、人員基本資料；看不到薪資",
  general_affairs: "總務行政：只進後台總務區（公務車、值日／總機、公告與公司資訊）",
  hr_admin: "HR：全後台（人事、薪資、設定）",
  platform_admin: "平台管理員（老闆）：全後台＋指派管理員、重新開放鎖定月份等老闆權限",
};

function employmentTypeLabel(value: string | null) {
  return EMPLOYMENT_TYPES.find((item) => item.value === value)?.label ?? value ?? "—";
}


/** 錯誤訊息對照搬到 lib/employee-errors.ts（員工內頁共用）。 */
const describeError = describeEmployeeError;

/**
 * 員工列表表頭釘選共用 class。底線改用 th 自己的 inset 陰影（不是 tr 的 border-b）：
 * Tailwind v4 preflight 把 table 設成 border-collapse:collapse，collapse 後 tr 的邊框
 * 畫在表格「原位」，th 變 sticky 浮動捲動後底線就留在原地不會跟著走；兩者都留在窄螢幕
 * 未捲動時會疊成 2px。z-10 蓋過 tbody 內容，bg-white 對齊 Card 本身的白底。
 */
const STICKY_TH = "sticky top-0 z-10 bg-white shadow-[inset_0_-1px_0_var(--color-gray-200)]";

/**
 * 整列可點擊進員工內頁。點到列內互動元素（連結、按鈕、勾選框、選單等）不換頁；
 * 選單可能 portal 到列外，事件仍會冒泡過來，所以也排除「target 不在列 DOM 內」的情況。
 */
function isInteractiveClick(e: { target: EventTarget; currentTarget: Element }) {
  const target = e.target as Element | null;
  if (!target || !e.currentTarget.contains(target)) return true;
  return Boolean(target.closest("a,button,input,select,textarea,label,[role='menu'],[role='menuitem']"));
}

/** My Data 的一個可收合區（學歷、證照…）：標題帶筆數；按「＋ 新增」會一併展開。 */
function ProfileSection({
  title,
  count,
  adding,
  onToggleAdd,
  children,
}: {
  title: string;
  count: number;
  adding: boolean;
  onToggleAdd: () => void;
  children: ReactNode;
}) {
  return (
    <section>
      <Disclosure
        title={<span className="font-semibold">{title}（{count}）</span>}
        actions={
          <LinkButton onClick={onToggleAdd} aria-expanded={adding}>
            {adding ? "收合" : "＋ 新增"}
          </LinkButton>
        }
      >
        <div className="mt-2">{children}</div>
      </Disclosure>
    </section>
  );
}

const ROSTER_KEY = "/employees?include=profile";

export default function EmployeesPage() {
  const router = useRouter();
  const toast = useToast();
  // 登入者的 auth user id：拿來算 isSelf 給 employeeActionsFor（目前沒有「不能停用自己」的規則，只是傳真值）。
  const { session } = useSession();
  const selfUserId = session?.user.id ?? null;
  // 登入者能不能「管理」員工名冊：建立帳號／改員工資料／重設密碼／停用／批次建立／異動紀錄在 API 都是 requireHrAdmin，
  // My Data 維護是「本人或 HR」，資料異動核准也只有 HR——會計（可進後台、只能唯讀看名冊，GET /employees 放行 requireFinance）
  // 按了只會 403，所以這些入口只給 HR／平台管理員（isHrRole，不是 isAdminRole：後者含會計）。
  // 取不到角色就當不能：API 才是真正的守門，這裡只是不顯示按了必 403 的入口。/me 已由 AuthGate／AdminGate 先抓進快取，
  // 同步 peek 讓 HR 第一個畫面就有按鈕，不會閃一下才長出來。
  const [canManage, setCanManage] = useState(() => isHrRole(peekMeCached()?.role));
  useEffect(() => {
    let active = true;
    getMeCached()
      .then((me) => {
        if (active) setCanManage(isHrRole(me.role));
      })
      .catch(() => {
        if (active) setCanManage(false);
      });
    return () => {
      active = false;
    };
  }, []);
  // 特權帳號邊界（2026-10-11，lib/privileged-accounts.ts）：登入者是誰、老闆與老闆指定的人是誰，決定
  // 角色下拉能不能選「平台管理員」、哪幾列的重設密碼／寄信被停用。後端同樣擋（403），這裡只是不讓人按了才被拒；
  // 還沒載入完＝不鎖（以後端為準）。
  const [viewer, setViewer] = useState<PrivilegeViewer | null>(() => {
    const cached = peekMeCached();
    return cached ? { id: cached.id, role: cached.role } : null;
  });
  const [privilegePolicy, setPrivilegePolicy] = useState<PrivilegePolicy>({ bossEmpId: null, designated: [] });
  useEffect(() => {
    let active = true;
    Promise.all([getMeCached(), getBrandingCached()])
      .then(([me, brand]) => {
        if (!active) return;
        setViewer({ id: me.id, role: me.role });
        setPrivilegePolicy(privilegePolicyOf(brand.features));
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);
  const canAssignPlatform = canAssignPlatformAdmin(viewer);
  const createRoleOptions = useMemo(() => roleOptionsFor(ROLES, viewer), [viewer]);
  const credentialsLockedOf = (employee: { id: string; role: string }) =>
    credentialsLockedFor(viewer, { id: employee.id, role: employee.role }, privilegePolicy);
  const [rows, setRows] = useState<EmployeeWithProfile[]>([]);
  const [depts, setDepts] = useState<Department[]>([]);
  const [loading, setLoading] = useState(true);
  /** 名冊還沒跟伺服器對過（先畫了上次的，或沒讀到）：批次指派停用。 */
  const [stale, setStale] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [role, setRole] = useState("employee");
  const [deptId, setDeptId] = useState("");
  const [empNo, setEmpNo] = useState("");
  const [employmentType, setEmploymentType] = useState("regular");
  const [hireDate, setHireDate] = useState("");
  // 工號沒動過就用建議的下一號（依現有工號格式）；自己改過（含清空）就照改的。
  const [empNoEdited, setEmpNoEdited] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  /** 從招募「轉為員工」帶過來的錄用單（?fromOffer=）；核薪只顯示、不寫入薪資。 */
  const [fromOffer, setFromOffer] = useState<{ salary: string | null } | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  // 批次建立帳號改走 BatchImportButton（Excel 範本面板）；這裡只留「只建帳號、不寄信」的選項。
  const [bulkNoEmail, setBulkNoEmail] = useState(false);

  const [shifts, setShifts] = useState<Shift[]>([]);
  // 員工所屬公司（2026-10-25）：編輯下拉、列表篩選、多選批次指派。
  const [companies, setCompanies] = useState<Company[]>([]);
  // 公司篩選跟左下角的公司切換是同一個；「未指派」不是公司，只在看全集團時當頁內篩選。
  const { companyId: scopeCompanyId } = useCompanyScope();
  const [unassignedOnly, setUnassignedOnly] = useState(false);
  const companyFilter = scopeCompanyId ?? (unassignedOnly ? UNASSIGNED_FILTER : "");
  function setCompanyFilter(next: string) {
    setUnassignedOnly(next === UNASSIGNED_FILTER);
    setSelectedIds(new Set());
    setCompanyScope(next && next !== UNASSIGNED_FILTER ? next : null);
  }
  // 從左下角切換時也一樣：清掉勾選，不會動到看不見的人。
  useOnCompanyChange((id) => {
    setSelectedIds(new Set());
    if (id) setUnassignedOnly(false);
  });
  /** 新增員工的所屬公司；null＝沒動過，用目前切換的公司（停用的不帶）。 */
  const [createCompany, setCreateCompany] = useState<string | null>(null);
  // 在職狀態篩選（2026-11-17 業主：已離職不要出現在列表，但要有地方查）。預設在職；寫入 ?status= 方便分享連結。
  const [statusFilter, setStatusFilterState] = useState<EmploymentStatusFilter>("active");
  const [searchText, setSearchText] = useState("");
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [batchCompanyId, setBatchCompanyId] = useState("");
  const [batchBusy, setBatchBusy] = useState(false);
  const [batchError, setBatchError] = useState<string | null>(null);
  const [profileEmpId, setProfileEmpId] = useState<string | null>(null);
  const [profile, setProfile] = useState<ProfileAggregate | null>(null);
  const [profileValues, setProfileValues] = useState<MyDataValues>(() => mydataValuesFrom(null));
  const [profileLoaded, setProfileLoaded] = useState<MyDataValues>(() => mydataValuesFrom(null));
  /** 剛新增的「調部門」經歷，單位跟員工目前單位不同 → 提醒去改員工資料。 */
  const [deptMismatch, setDeptMismatch] = useState<{ employeeId: string; deptName: string } | null>(null);
  const [profileTab, setProfileTab] = useState<"basic" | "contact">("basic");
  const [showEduForm, setShowEduForm] = useState(false);
  const [showCertForm, setShowCertForm] = useState(false);
  const [showWorkForm, setShowWorkForm] = useState(false);
  const [showJobForm, setShowJobForm] = useState(false);
  const [eduDraft, setEduDraft] = useState({
    school: "",
    degree: "",
    majorCategory: "",
    major: "",
    studyType: "日間部",
    studyStatus: "畢業",
    region: "",
    startDate: "",
    endDate: "",
    isHighest: false,
  });
  const [eduProofFile, setEduProofFile] = useState<File | null>(null);
  const [certDraft, setCertDraft] = useState({ name: "", issuer: "", issuedDate: "", expiryDate: "" });
  const [certAttachmentFile, setCertAttachmentFile] = useState<File | null>(null);
  const [workDraft, setWorkDraft] = useState({ company: "", title: "", startDate: "", endDate: "", description: "" });
  const [jobDraft, setJobDraft] = useState({
    effectiveDate: "",
    action: "資料調整",
    deptId: "",
    grade: "",
    title: "",
  });

  const deptNameMap = useMemo(() => new Map(depts.map((dept) => [dept.id, dept.name])), [depts]);
  const selectedEmployee = rows.find((employee) => employee.id === profileEmpId) ?? null;

  // 只有這一頁與薪資作業頁（證號搜尋）帶 include=profile 拿全員個資欄位（其餘頁面的 getEmployees() 不帶，見 admin-api）。
  const rowsSeq = useRef(0);
  const fetchRows = useCallback(async () => {
    const seq = ++rowsSeq.current;
    setStale(true);
    const [empRes, deptRes] = await Promise.all([fetchPage(ROSTER_KEY, getEmployeesWithProfile), getDepartments()]);
    if (seq !== rowsSeq.current) return; // 又重抓了一次：由後面那次收尾
    setRows(empRes.employees);
    setDepts(deptRes.departments);
    setStale(false);
  }, []);

  const load = useCallback(async () => {
    // 剛看過名冊：先畫上次的，背景更新（寫入、登出、切公司後沒有舊的可畫）。
    const old = peekPage<Awaited<ReturnType<typeof getEmployeesWithProfile>>>(ROSTER_KEY);
    if (old) setRows(old.employees);
    setLoading(!old);
    try {
      await fetchRows();
      setError(null);
    } catch (err) {
      setError(apiErrorMessage(err, "載入失敗"));
    } finally {
      setLoading(false);
    }
  }, [fetchRows]);

  const { submitting: profileBusy, submitOnce } = useSubmitOnce((err) => toast.show(apiErrorMessage(err, "儲存失敗"), "error"));
  const profileEmpRef = useRef(profileEmpId);
  profileEmpRef.current = profileEmpId;
  const loadProfile = useCallback(async (employeeId: string) => {
    const data = await getEmployeeProfile(employeeId);
    // 已經改看別人：慢回來的資料不能蓋上去，否則會把甲的資料存到乙。
    if (profileEmpRef.current !== null && profileEmpRef.current !== employeeId) return;
    setProfile(data);
    const values = mydataValuesFrom(data.profile);
    setProfileValues(values);
    setProfileLoaded(values);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // 預設班別下拉的選項（/admin/shifts 的班別）；抓不到就只剩「依公司規則」。
  useEffect(() => {
    getShifts()
      .then((res) => setShifts(res.shifts))
      .catch(() => setShifts([]));
  }, []);
  const shiftNameMap = useMemo(() => new Map(shifts.map((shift) => [shift.id, shift])), [shifts]);

  // 所屬公司下拉／篩選的選項（名冊 → 公司主體）；抓不到就只剩「未指派」。
  useEffect(() => {
    listCompanies()
      .then((res) => setCompanies(res.companies))
      .catch(() => setCompanies([]));
  }, []);
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    setStatusFilterState(parseStatusFilter(params.get("status")));
    setSearchText(params.get("q") ?? "");
  }, []);
  // 搜尋字寫回 URL（?q=），方便分享連結。
  useEffect(() => {
    const url = new URL(window.location.href);
    const q = searchText.trim();
    if ((url.searchParams.get("q") ?? "") === q) return;
    if (q) url.searchParams.set("q", q);
    else url.searchParams.delete("q");
    window.history.replaceState(window.history.state, "", url.toString());
  }, [searchText]);
  function setStatusFilter(next: EmploymentStatusFilter) {
    setStatusFilterState(next);
    // 換篩選就清勾選：避免批次動作套到畫面上看不到的人。
    setSelectedIds(new Set());
    const url = new URL(window.location.href);
    if (next === "active") url.searchParams.delete("status");
    else url.searchParams.set("status", next);
    window.history.replaceState(window.history.state, "", url.toString());
  }
  // N 依目前公司篩選計算。
  const terminatedCount = useMemo(() => countTerminated(filterByCompany(rows, companyFilter)), [rows, companyFilter]);
  const visibleRows = useMemo(
    () => searchEmployees(filterByEmploymentStatus(filterByCompany(rows, companyFilter), statusFilter), searchText),
    [rows, companyFilter, statusFilter, searchText],
  );
  const visibleIds = useMemo(() => visibleRows.map((row) => row.id), [visibleRows]);
  const unassignedCount = useMemo(() => filterByEmploymentStatus(filterByCompany(rows, UNASSIGNED_FILTER), statusFilter).length, [rows, statusFilter]);
  const createCompanyId = createCompany ?? (companies.some((c) => c.id === scopeCompanyId && c.isActive !== false) ? (scopeCompanyId as string) : "");
  /** 沒動過也沒切公司 → 不帶，照後端預設（只有一家時帶那家）；有選（含選「未指派」）→ 照選的。 */
  const createCompanyBody = createCompany === null && !createCompanyId ? {} : { companyId: createCompanyId || null };
  const allVisibleSelected = visibleIds.length > 0 && visibleIds.every((id) => selectedIds.has(id));
  // 批次動作只套用「畫面上看得到且已勾選」的人（換搜尋字／公司篩選後被藏起來的勾選不送）。
  const selectedVisibleIds = useMemo(() => visibleIds.filter((id) => selectedIds.has(id)), [visibleIds, selectedIds]);

  /** 多選批次指派所屬公司（「」＝改回未指派）。成功後清掉勾選、靜默重載。 */
  async function applyBatchCompany() {
    if (batchBusy || stale || selectedVisibleIds.length === 0) return;
    setBatchBusy(true);
    setBatchError(null);
    try {
      const res = await assignEmployeesCompany(selectedVisibleIds, batchCompanyId || null);
      const target = batchCompanyId ? (companies.find((c) => c.id === batchCompanyId)?.name ?? "所選公司") : "未指派";
      setMessage(`已把 ${res.updated} 位員工指派到「${target}」`);
      setSelectedIds(new Set());
      await fetchRows();
    } catch (err) {
      setBatchError(describeError(err, "批次指派失敗"));
    } finally {
      setBatchBusy(false);
    }
  }

  const actions = useEmployeeAccountActions({
    onChanged: fetchRows,
    onOpenProfile: (target) => void openProfile(target.id),
  });

  // 員工內頁的「My Data」連回來時帶 ?profile=<id>：載入後直接展開那位員工的 My Data 維護區並捲過去。
  useEffect(() => {
    const target = new URLSearchParams(window.location.search).get("profile");
    if (!target || !canManage) return;
    void openProfile(target).then(() => {
      document.getElementById("employee-profile-panel")?.scrollIntoView({ behavior: "smooth", block: "start" });
    });
    // 只在第一次進頁面時處理；canManage 從快取同步取得，之後變動不重開。
  }, []);

  // 員工下拉底部「＋ 新增員工（邀請流程）」帶 ?create=1：直接展開新增帳號／邀請表單。
  useEffect(() => {
    if (new URLSearchParams(window.location.search).get("create") === "1" && canManage) setCreateOpen(true);
  }, [canManage]);

  // 招募頁「轉為員工」帶 ?fromOffer=<錄用單 id>（網址不含個資）：等名冊載入後讀錄用單預填新增表單，由人資確認才建立。
  useEffect(() => {
    const offerId = new URLSearchParams(window.location.search).get("fromOffer");
    if (!offerId || !canManage || loading) return;
    let active = true;
    (async () => {
      const [{ offers }, { candidates }, reqs] = await Promise.all([getOffers({ status: "accepted" }), getCandidates(), getJobRequisitions()]);
      if (!active) return;
      const offer = offers.find((item) => item.id === offerId);
      const candidate = candidates.find((item) => item.id === offer?.candidate_id);
      clearFromOfferParam();
      if (!offer || !candidate) {
        setError("找不到這張錄用單，或候選人還沒接受錄用。請回招募頁確認。");
        return;
      }
      const draft = draftFromOffer(offer, candidate, reqs["job-requisitions"].find((item) => item.id === candidate.requisition_id));
      setName(draft.name);
      setEmail(draft.email);
      setHireDate(draft.hireDate);
      setDeptId(draft.deptId);
      setEmploymentType(draft.employmentType);
      setFromOffer({ salary: offer.salary });
      setCreateOpen(true);
    })().catch((err) => {
      if (active) setError(describeError(err, "讀取錄用單失敗"));
    });
    return () => {
      active = false;
    };
  }, [canManage, loading]);

  function clearFromOfferParam() {
    const url = new URL(window.location.href);
    url.searchParams.delete("fromOffer");
    window.history.replaceState(window.history.state, "", url.toString());
  }

  function resetCreateForm() {
    setEmail("");
    setName("");
    setPassword("");
    setRole("employee");
    setDeptId("");
    setEmpNo("");
    setEmpNoEdited(false);
    setEmploymentType("regular");
    setHireDate("");
    setFromOffer(null);
    setCreateCompany(null);
  }

  const suggestedEmpNo = useMemo(() => suggestEmpNo(rows.map((row) => row.emp_no)), [rows]);
  const empNoValue = empNoEdited ? empNo : suggestedEmpNo;
  const offerDuplicate = fromOffer ? convertedEmployee({ email }, rows) : null;
  const offerSameName = fromOffer && !offerDuplicate ? sameNameEmployees(name, rows) : [];

  async function openProfile(employeeId: string) {
    setProfileEmpId(employeeId);
    setDeptMismatch(null);
    setProfile(null);
    setError(null);
    try {
      await loadProfile(employeeId);
    } catch (err) {
      setError(apiErrorMessage(err, "載入 My Data 失敗"));
    }
  }

  async function onInvite(event: FormEvent) {
    event.preventDefault();
    setFormError(null);
    if (!email.trim() || !name.trim()) {
      setFormError("請填寫 Email 與姓名");
      return;
    }
    if (offerDuplicate) {
      setFormError(`這位錄用人選已經是員工（${offerDuplicate.name}），不重複建立。`);
      return;
    }
    if (password && password.length < 8) {
      setFormError("初始密碼至少 8 碼；留空則改寄邀請信讓員工自設密碼");
      return;
    }
    setSubmitting(true);
    try {
      if (password) {
        const created = await inviteEmployee({
          email: email.trim(),
          name: name.trim(),
          password,
          role,
          deptId: deptId || undefined,
          empNo: empNoValue.trim() || undefined,
          employmentType,
          hireDate: hireDate || undefined,
          ...createCompanyBody,
        });
        const historyNote = created.jobHistory === "failed" ? "。職務經歷「新進」沒有記錄成功，請到 My Data 手動新增" : "";
        setMessage(`已建立 ${name.trim()} 的帳號（配發初始密碼，首次登入會被要求改密碼）${historyNote}`);
      } else {
        // 不填密碼：走批次邀請的單行 CSV，建 auth user＋寄邀請信（或 dryRun 回連結）。
        const res = await bulkInviteEmployees(
          toInviteCsv({
            name: name.trim(),
            email: email.trim(),
            empNo: empNoValue.trim() || undefined,
            deptName: deptId ? deptNameMap.get(deptId) : undefined,
            employmentType,
            hireDate: hireDate || undefined,
            role,
          }),
          { singleCreate: true, ...createCompanyBody },
        );
        const row = res.rows[0];
        if (!row || row.action === "skipped") {
          setFormError(row?.error ? describeInviteRowError(row.error, "邀請失敗") : "邀請失敗");
          return;
        }
        actions.showLinkResult(name.trim(), {
            sent: row.sent === true,
            dryRun: res.dryRun,
            type: row.type ?? "invite",
            email: row.email ?? email.trim(),
            action: row.action,
            link: row.link,
        });
        setMessage(res.dryRun ? `已建立 ${name.trim()} 的帳號（未寄信，請複製下方連結轉交）` : `已建立 ${name.trim()} 的帳號並寄出邀請信`);
      }
      resetCreateForm();
      await load();
    } catch (err) {
      setFormError(describeError(err, "邀請失敗"));
    } finally {
      setSubmitting(false);
    }
  }

  async function saveProfileFields(event: FormEvent) {
    event.preventDefault();
    if (!profileEmpId) return;
    await saveEmployeeProfile(profileEmpId, mydataSaveBody(profileValues));
    setMessage("My Data 已儲存");
    await loadProfile(profileEmpId);
  }

  async function submitEducation(event: FormEvent) {
    event.preventDefault();
    if (!profileEmpId) return;
    if (!eduDraft.school.trim()) return;
    const created = await addEmployeeEducation(profileEmpId, {
      school: eduDraft.school.trim(),
      isHighest: eduDraft.isHighest,
      majorCategory: eduDraft.majorCategory.trim() || undefined,
      major: eduDraft.major.trim() || undefined,
      degree: eduDraft.degree.trim() || undefined,
      studyType: eduDraft.studyType.trim() || undefined,
      studyStatus: eduDraft.studyStatus.trim() || undefined,
      region: eduDraft.region.trim() || undefined,
      startDate: eduDraft.startDate || undefined,
      endDate: eduDraft.endDate || undefined,
    });
    let attachmentError: unknown = null;
    if (eduProofFile) await uploadEmployeeEducationAttachment(created.id, eduProofFile).catch((err) => { attachmentError = err ?? new Error(""); });
    setEduDraft({ school: "", degree: "", majorCategory: "", major: "", studyType: "日間部", studyStatus: "畢業", region: "", startDate: "", endDate: "", isHighest: false });
    setEduProofFile(null);
    setShowEduForm(false);
    await loadProfile(profileEmpId);
    // 資料已建立、只有附件沒傳上：講清楚，免得重送變兩筆。
    if (attachmentError) toast.show(`資料已新增，但附件沒有傳上去（${apiErrorMessage(attachmentError, "請稍後再試")}）。`, "error");
  }

  async function submitCertification(event: FormEvent) {
    event.preventDefault();
    if (!profileEmpId) return;
    if (!certDraft.name.trim()) return;
    const created = await addEmployeeCertification(profileEmpId, {
      name: certDraft.name.trim(),
      issuer: certDraft.issuer.trim() || undefined,
      issuedDate: certDraft.issuedDate || undefined,
      expiryDate: certDraft.expiryDate || undefined,
    });
    let attachmentError: unknown = null;
    if (certAttachmentFile) await uploadEmployeeCertificationAttachment(created.id, certAttachmentFile).catch((err) => { attachmentError = err ?? new Error(""); });
    setCertDraft({ name: "", issuer: "", issuedDate: "", expiryDate: "" });
    setCertAttachmentFile(null);
    setShowCertForm(false);
    await loadProfile(profileEmpId);
    // 資料已建立、只有附件沒傳上：講清楚，免得重送變兩筆。
    if (attachmentError) toast.show(`資料已新增，但附件沒有傳上去（${apiErrorMessage(attachmentError, "請稍後再試")}）。`, "error");
  }

  async function onProfilePhotoFile(file: File | null) {
    if (!profileEmpId || !file) return;
    await uploadEmployeeProfilePhoto(profileEmpId, file);
    await loadProfile(profileEmpId);
  }

  async function removeProfilePhoto() {
    if (!profileEmpId) return;
    await deleteEmployeeProfilePhoto(profileEmpId);
    await loadProfile(profileEmpId);
  }

  async function submitWorkHistory(event: FormEvent) {
    event.preventDefault();
    if (!profileEmpId) return;
    if (!workDraft.company.trim()) return;
    await addEmployeeWorkHistory(profileEmpId, {
      company: workDraft.company.trim(),
      title: workDraft.title.trim() || undefined,
      startDate: workDraft.startDate || undefined,
      endDate: workDraft.endDate || undefined,
      description: workDraft.description.trim() || undefined,
    });
    setWorkDraft({ company: "", title: "", startDate: "", endDate: "", description: "" });
    setShowWorkForm(false);
    await loadProfile(profileEmpId);
  }

  async function submitJobHistory(event: FormEvent) {
    event.preventDefault();
    if (!profileEmpId) return;
    if (!jobDraft.effectiveDate || !jobDraft.action.trim()) return;
    const selectedDeptId = jobDraft.deptId || profile?.basic.dept_id || "";
    const dept = depts.find((item) => item.id === selectedDeptId);
    await addEmployeeJobHistory(profileEmpId, {
      effectiveDate: jobDraft.effectiveDate,
      action: jobDraft.action.trim(),
      deptId: dept?.id ?? null,
      deptName: dept?.name ?? null,
      grade: jobDraft.grade.trim() || null,
      title: jobDraft.title.trim() || null,
    });
    // 經歷只是紀錄：選的單位跟員工目前單位不同就提醒（不自動改單位）。
    const moved = jobDraft.action === "調部門" && dept && dept.id !== (profile?.basic.dept_id ?? null);
    setDeptMismatch(moved ? { employeeId: profileEmpId, deptName: dept.name } : null);
    setJobDraft({ effectiveDate: "", action: "資料調整", deptId: "", grade: "", title: "" });
    setShowJobForm(false);
    await loadProfile(profileEmpId);
  }

  async function copyText(text: string, what = "連結") {
    try {
      await navigator.clipboard.writeText(text);
      setMessage(`已複製${what}`);
    } catch {
      setError(`無法自動複製，請手動選取${what}`);
    }
  }

  async function copyEmail(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      toast.show("已複製 Email", "success");
    } catch {
      toast.show("無法自動複製，請手動選取 Email", "error");
    }
  }

  /** 批次建立帳號的結果表（顯示在匯入面板內）：行／姓名／Email／結果／連結＋複製。 */
  function renderBulkInviteResult(bulkResult: BulkInviteResult) {
    return (
      <div className="space-y-3">
        <p className="text-sm text-gray-700">
          新建 <span className="font-medium">{bulkResult.created}</span>、綁定既有員工 <span className="font-medium">{bulkResult.bound}</span>、
          寄出 <span className="font-medium">{bulkResult.sent}</span>、略過 <span className="font-medium">{bulkResult.skipped}</span>
          {bulkResult.dryRun && <span className="ml-2 text-amber-700">（未寄信：請逐列複製連結轉交）</span>}
        </p>
        <StickyTableScroll>
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b border-gray-200 text-xs text-gray-500">
                <th className="py-2 pr-4">行</th>
                <th className="py-2 pr-4">姓名</th>
                <th className="py-2 pr-4">Email</th>
                <th className="py-2 pr-4">結果</th>
                <th className="py-2">連結 / 訊息</th>
              </tr>
            </thead>
            <tbody>
              {bulkResult.rows.map((row) => (
                <tr key={row.line} className="border-b border-gray-50 align-top">
                  <td className="py-2 pr-4 text-gray-500">{row.line}</td>
                  <td className="py-2 pr-4">{row.name ?? "—"}</td>
                  <td className="py-2 pr-4 text-gray-600">{row.email ?? "—"}</td>
                  <td className="py-2 pr-4">
                    {row.action === "skipped" ? (
                      <span className="rounded-full bg-red-100 px-2 py-1 text-xs text-red-600">略過</span>
                    ) : (
                      <span className="rounded-full bg-green-100 px-2 py-1 text-xs text-green-700">
                        {row.action === "created" ? "新建" : "綁定"}{row.sent ? "・已寄信" : row.link ? "・待轉交" : ""}
                      </span>
                    )}
                  </td>
                  <td className="py-2">
                    {row.error && <p className="text-xs text-red-600">{row.error}</p>}
                    {row.warning && <p className="text-xs text-amber-700">{row.warning}</p>}
                    {row.link && (
                      <div className="flex flex-col gap-1 sm:flex-row sm:items-center">
                        <input readOnly className="w-full min-w-64 rounded-md border border-gray-200 px-2 py-1 font-mono text-xs" value={row.link} onFocus={(event) => event.currentTarget.select()} />
                        <button type="button" onClick={() => void copyText(row.link ?? "")} className="shrink-0 text-xs text-gray-600 hover:underline">複製</button>
                      </div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </StickyTableScroll>
      </div>
    );
  }

  const profileFields = visibleMydataFields(profileTab, profileValues, profileLoaded);

  return (
    <>
      {message && <p className="rounded-lg bg-green-50 px-4 py-2 text-sm text-green-700">{message}</p>}

      {/* 2026-11-17 薪資設定不完整（缺本薪／時薪）提示：HR／平台管理員／會計；名單點進該員工「薪資與勞健保」區。 */}
      {isAdminRole(viewer?.role) && <IncompleteSalaryNotice variant="employees" linkable={isHrRole(viewer?.role)} />}

      {/* 資料異動待審是 HR 的核准佇列（核准／退回只有 HR 能打）；會計只會看到自己的待審單，按了必 403，所以不顯示。 */}
      {canManage && <ProfileChangeQueue onApplied={() => void load()} />}

      {/* 帳號動作的結果卡（邀請信／重設密碼信連結、暫時密碼）與設定密碼面板、異動紀錄抽屜：與員工內頁共用。 */}
      {actions.panels}

      {canManage && (
        <CollapsibleCard
          title="新增員工帳號"
          open={createOpen}
          onOpenChange={setCreateOpen}
          hint="填姓名＋Email 即可：初始密碼留空會寄邀請信讓同仁自設密碼；填了則直接配發（同仁首次登入須改密碼）。"
        >
          <form onSubmit={onInvite} className="space-y-4">
            {fromOffer && (
              <div className="rounded-md bg-sky-50 px-3 py-2 text-sm text-sky-900" data-testid="from-offer">
                <p>
                  已從招募帶入錄用資料，請確認後再建立。核薪 {formatMoney(fromOffer.salary === null ? null : Number(fromOffer.salary), { empty: "未填" })}
                  （僅供參考，不會自動寫入薪資；建立後請到該員工的「薪資與勞健保」設定）。
                </p>
                {offerDuplicate && (
                  <p className="mt-1 text-red-700">
                    這位已經是員工，不能重複建立：
                    <Link href={employeeDetailHref(offerDuplicate.id)} className="font-medium underline">{offerDuplicate.name}</Link>
                  </p>
                )}
                {offerSameName.length > 0 && (
                  <p className="mt-1 text-amber-800">
                    {offerSameName.some((e) => isLikelyConverted({ name, hireDate }, e))
                      ? "名冊裡已有姓名與到職日都相同的員工（Email 不同），很可能已經建立過，請先確認："
                      : "名冊裡已有同名員工，請先確認不是同一位："}
                    {offerSameName.map((e) => (
                      <Link key={e.id} href={employeeDetailHref(e.id)} className="mr-2 font-medium underline">{e.name}{e.emp_no ? `（${e.emp_no}）` : ""}</Link>
                    ))}
                  </p>
                )}
                <button type="button" onClick={resetCreateForm} className="mt-1 text-xs underline">不帶入，清空表單</button>
              </div>
            )}
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-4">
              <div>
                <label className={labelCls}>Email</label>
                <input type="email" className={inputCls} value={email} onChange={(event) => setEmail(event.target.value)} />
              </div>
              <div>
                <label className={labelCls}>姓名</label>
                <input className={inputCls} value={name} onChange={(event) => setName(event.target.value)} />
              </div>
              <div>
                <label className={labelCls}>工號</label>
                <input className={inputCls} value={empNoValue} onChange={(event) => { setEmpNoEdited(true); setEmpNo(event.target.value); }} />
                {!empNoEdited && suggestedEmpNo && <p className="mt-1 text-xs text-gray-400">自動帶下一號，可改</p>}
              </div>
              <div>
                <label className={labelCls}>到職日</label>
                <input type="date" className={inputCls} value={hireDate} onChange={(event) => setHireDate(event.target.value)} />
                <p className="mt-1 text-xs text-gray-400">填了會自動記一筆「新進」職務經歷</p>
              </div>
              <div>
                <label className={labelCls}>初始密碼（選填）</label>
                <input type="text" className={inputCls} placeholder="留空＝寄邀請信" value={password} onChange={(event) => setPassword(event.target.value)} />
              </div>
              <div>
                <label className={labelCls}>角色</label>
                <select className={inputCls} value={role} onChange={(event) => setRole(event.target.value)}>
                  {createRoleOptions.map((item) => <option key={item.value} value={item.value} disabled={item.disabled}>{item.label}</option>)}
                </select>
                {!canAssignPlatform && <p className="mt-1 text-xs text-gray-400" data-testid="platform-admin-note">{PLATFORM_ADMIN_ASSIGN_NOTE}</p>}
              </div>
              <div>
                <label className={labelCls}>單位</label>
                <SearchableSelect options={departmentOptionsOf(depts)} value={deptId} onChange={setDeptId} placeholder="輸入單位名稱搜尋" emptyLabel="不指定" ariaLabel="單位" />
              </div>
              {companies.length > 0 && (
                <div>
                  <label className={labelCls} htmlFor="emp-create-company">所屬公司</label>
                  <SearchableSelect id="emp-create-company" options={companySearchOptions(companies)} value={createCompanyId} onChange={setCreateCompany} placeholder="輸入公司名稱搜尋" emptyLabel={createCompany === null && companies.filter((c) => c.isActive !== false).length === 1 ? "自動帶入" : "未指派"} ariaLabel="所屬公司" />
                </div>
              )}
              <div>
                <label className={labelCls}>身分類別</label>
                <select className={inputCls} value={employmentType} onChange={(event) => setEmploymentType(event.target.value)}>
                  {EMPLOYMENT_TYPES.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
                </select>
              </div>
            </div>
            {formError && <ErrorText>{formError}</ErrorText>}
            <PrimaryButton type="submit" disabled={submitting || offerDuplicate !== null}>{submitting ? "處理中…" : password ? "建立帳號（配發密碼）" : "建立帳號並寄邀請信"}</PrimaryButton>
          </form>
        </CollapsibleCard>
      )}

      <Card>
        <div className="mb-4 flex items-center justify-between gap-3">
          <h2 className="text-sm font-medium text-gray-500">員工列表（目前顯示 {visibleRows.length} 人／共 {rows.length} 人，已離職 {terminatedCount} 人）</h2>
          {/* 批次建立帳號改成「下載 Excel 範本 → 填完上傳」的面板（原本是一張貼 CSV 的卡片）；
              「只建帳號、不寄信」放在面板的確認步驟，對應 API 的 options.dryRunInvite。 */}
          {canManage && (
            <BatchImportButton
              kind="employees"
              label="批次建立帳號"
              description="只有姓名與 Email 必填。工號或姓名對得上「尚未開通帳號」的既有員工會直接綁定，否則新建；同名多人請補工號。"
              options={{ dryRunInvite: bulkNoEmail || undefined }}
              onDone={load}
              extra={
                <label className="flex cursor-pointer select-none items-center gap-2 text-sm text-gray-600">
                  <input
                    type="checkbox"
                    checked={bulkNoEmail}
                    onChange={(event) => setBulkNoEmail(event.target.checked)}
                    className="h-4 w-4 rounded border-gray-300 accent-[var(--brand)]"
                  />
                  只建帳號、不寄信（取得連結手動轉交）
                </label>
              }
              renderResult={(res) => (isBulkInviteResult(res.result) ? renderBulkInviteResult(res.result) : null)}
            />
          )}
        </div>
        {/* 所屬公司：篩選＋多選批次指派（2026-10-25）。集團總覽依它把在職人數、人事成本歸到公司；未指派不分攤。 */}
        {rows.length > 0 && (
          <div className="mb-3 flex flex-wrap items-end gap-3">
            <div>
              <label className={labelCls} htmlFor="emp-company-filter">所屬公司</label>
              <SearchableSelect
                id="emp-company-filter"
                options={[
                  { id: UNASSIGNED_FILTER, label: "未指派" },
                  ...companies.map((company) => ({
                    id: company.id,
                    label: `${company.name}${company.isActive === false ? "（已停用）" : ""}`,
                    searchText: company.name,
                  })),
                ]}
                value={companyFilter}
                onChange={setCompanyFilter}
                placeholder="輸入公司名稱搜尋"
                emptyLabel="全集團"
                ariaLabel="所屬公司"
              />
            </div>
            <div>
              <label className={labelCls} htmlFor="emp-status-filter">在職狀態</label>
              <select
                id="emp-status-filter"
                className={inputCls}
                value={statusFilter}
                onChange={(event) => setStatusFilter(parseStatusFilter(event.target.value))}
              >
                {EMPLOYMENT_STATUS_FILTERS.map((option) => (
                  <option key={option.value} value={option.value}>{option.label}</option>
                ))}
              </select>
            </div>
            <div>
              <label className={labelCls} htmlFor="emp-search">搜尋</label>
              <input
                id="emp-search"
                type="search"
                className={inputCls}
                placeholder="姓名、工號、Email"
                value={searchText}
                onChange={(event) => setSearchText(event.target.value)}
              />
            </div>
            <label className="flex cursor-pointer items-center gap-1.5 self-center pb-1 text-sm text-gray-600">
              <input
                type="checkbox"
                checked={statusFilter !== "active"}
                onChange={(event) => setStatusFilter(event.target.checked ? "all" : "active")}
                className="h-4 w-4 rounded border-gray-300 accent-[var(--brand)]"
                data-testid="show-terminated-toggle"
              />
              顯示已離職員工（{terminatedCount}）
            </label>
            {canManage && selectedVisibleIds.length > 0 && (
              <div className="flex flex-wrap items-end gap-2 rounded-lg bg-slate-50 px-3 py-2" data-testid="batch-company-bar">
                <span className="self-center text-sm text-gray-700">已選 {selectedVisibleIds.length} 人，指派到</span>
                <div className="min-w-48">
                  <SearchableSelect options={companySearchOptions(companies)} value={batchCompanyId} onChange={setBatchCompanyId} placeholder="輸入公司名稱搜尋" emptyLabel="未指派" ariaLabel="批次指派的公司" />
                </div>
                <Button onClick={() => void applyBatchCompany()} disabled={batchBusy || stale}>
                  {batchBusy ? "指派中…" : "套用"}
                </Button>
                <button
                  type="button"
                  onClick={() => setSelectedIds(new Set())}
                  disabled={batchBusy}
                  className="self-center text-xs text-gray-500 underline hover:text-gray-800 disabled:opacity-50"
                >
                  取消勾選
                </button>
              </div>
            )}
          </div>
        )}
        <CompanyHiddenNote className="mb-3">{unassignedCount > 0 && `另有 ${unassignedCount} 位未指派公司，不在這裡。`}</CompanyHiddenNote>
        {batchError && <div className="mb-3"><ErrorText>{batchError}</ErrorText></div>}
        {error && <div className="mb-3"><ErrorText>{error}</ErrorText></div>}
        {loading ? (
          <Empty>載入中…</Empty>
        ) : rows.length === 0 ? (
          <Empty>尚無員工</Empty>
        ) : visibleRows.length === 0 ? (
          <Empty>
            {searchText.trim()
              ? "找不到符合的員工"
              : statusFilter === "terminated"
                ? "沒有已離職員工"
                : companyFilter
                  ? "這家公司目前沒有員工"
                  : "沒有在職員工"}
          </Empty>
        ) : (
          // 外框：直向超過視窗高度、橫向超過寬度都在框內捲（表頭釘上方）。
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="text-xs text-gray-500">
                  {canManage && (
                    <th className={`${STICKY_TH} w-8 py-2 pr-2`}>
                      <input
                        type="checkbox"
                        aria-label="全選畫面上的員工"
                        checked={allVisibleSelected}
                        onChange={() => setSelectedIds((cur) => toggleAllVisible(cur, visibleIds))}
                        className="h-4 w-4 rounded border-gray-300 accent-[var(--brand)]"
                      />
                    </th>
                  )}
                  {/* 2026-10-27 業主「一目瞭然」：Email 併入員工欄、所屬公司併入單位欄、生日與身分證同欄，1280px 桌機不用左右捲動。 */}
                  {/* 最小寬只在 sm 以上套用：手機上三欄合計 24rem 會超出螢幕，「角色/狀態」與「⋯」要往右捲才看得到。 */}
                  <th className={`${STICKY_TH} py-2 pr-3 sm:min-w-[11rem]`}>員工／Email</th>
                  <th className={`${STICKY_TH} py-2 pr-3 sm:min-w-[7rem]`}>單位/身分・所屬公司</th>
                  <th className={`${STICKY_TH} py-2 pr-3 sm:min-w-[6rem]`}>角色/狀態</th>
                  {canManage && <th className={`${STICKY_TH} py-2 pl-3 text-right`}>操作</th>}
                </tr>
              </thead>
              <tbody>
                {visibleRows.map((employee) => {
                  const leftLabel = terminatedLabel(employee);
                  return (
                  <tr
                    key={employee.id}
                    className={`cursor-pointer border-b border-gray-50 align-top hover:bg-gray-50 ${leftLabel ? "bg-gray-50/60 text-gray-400 opacity-70" : ""}`}
                    data-terminated={leftLabel ? "true" : undefined}
                    onClick={(e) => {
                      if (isInteractiveClick(e)) return;
                      // 正在選取文字（複製姓名、Email 等）不換頁。
                      if (typeof window !== "undefined" && (window.getSelection()?.toString() ?? "") !== "") return;
                      router.push(employeeDetailHref(employee.id));
                    }}
                  >
                      <>
                        {canManage && (
                          <td className="p-0 pr-2" onClick={(e) => e.stopPropagation()}>
                            {/* 整格都是勾選區：點格子空白處不換頁。 */}
                            <label className="flex cursor-pointer items-start justify-center py-3 pl-1 pr-1">
                              <input
                                type="checkbox"
                                aria-label={`勾選 ${employee.name}`}
                                checked={selectedIds.has(employee.id)}
                                onChange={() => setSelectedIds((cur) => toggleSelected(cur, employee.id))}
                                className="h-4 w-4 rounded border-gray-300 accent-[var(--brand)]"
                              />
                            </label>
                          </td>
                        )}
                        <td className="py-3 pr-3">
                          {/* 2026-10-27：點姓名進員工內頁（出勤統計表／薪資明細表在內頁分頁）。會計也進得去（唯讀）。 */}
                          <Link href={employeeDetailHref(employee.id)} className="font-medium text-gray-800 hover:underline">
                            {employee.name}
                          </Link>
                          <p className="text-xs text-gray-500">工號 {employee.emp_no ?? "—"}</p>
                          {(employee.default_shift_id || employee.features?.wfhPunch === false || employee.features?.noNightPremium) && (
                            <p className="text-xs text-gray-500">
                              {employee.default_shift_id
                                ? `班別 ${shiftNameMap.get(employee.default_shift_id)?.name ?? "（已刪除）"}`
                                : ""}
                              {employee.default_shift_id && employee.features?.wfhPunch === false ? "・" : ""}
                              {employee.features?.wfhPunch === false ? "不可在家打卡" : ""}
                              {(employee.default_shift_id || employee.features?.wfhPunch === false) && employee.features?.noNightPremium ? "・" : ""}
                              {employee.features?.noNightPremium ? "不計夜間加給" : ""}
                            </p>
                          )}
                          {credentialsLockedOf(employee) && (
                            <p className="text-xs text-amber-700" title={CREDENTIALS_LOCKED_NOTE} data-testid="credentials-locked-hint">
                              密碼僅老闆／平台管理員可重設
                            </p>
                          )}
                          {/* 有資料才顯示（2026-12 業主）：沒 Email 就整行不畫 */}
                          {hasValue(employee.email) && (
                          <div className="mt-0.5 flex items-start gap-1.5">
                            <span className="text-xs text-gray-500 break-all">{employee.email}</span>
                            {(
                              <button
                                type="button"
                                onClick={() => void copyEmail(employee.email ?? "")}
                                className="shrink-0 text-xs text-gray-400 hover:text-gray-700 hover:underline"
                                aria-label={`複製 ${employee.name} 的 Email`}
                              >
                                複製
                              </button>
                            )}
                          </div>
                          )}
                        </td>
                        <td className="py-3 pr-3 text-gray-600">
                          <p>{[deptNameMap.get(employee.dept_id ?? ""), employmentTypeLabel(employee.employment_type)].filter(hasValue).join(" / ")}</p>
                          <p className={`text-xs ${employee.company_id ? "text-gray-500" : "text-amber-700"}`}>{companyLabel(employee, companies)}</p>
                        </td>
                        <td className="py-3 pr-3">
                          <div className="flex flex-wrap gap-1">
                            {/* 狀態說明滑鼠移過去顯示（業主）：角色＝能進哪些後台、離職／停用、未開通帳號各自說明。 */}
                            <span className="rounded-full bg-gray-100 px-2 py-1 text-xs text-gray-600" title={ROLE_HINT[employee.role]}>{roleLabel(employee.role)}</span>
                            {leftLabel ? (
                              <span className="whitespace-nowrap rounded-full bg-gray-200 px-2 py-1 text-xs text-gray-600" title="已過離職日或帳號已停用：不能登入、不出現在選人下拉。再任請進內頁把狀態改回在職並更新到職日">{leftLabel}</span>
                            ) : (
                              employee.status !== "active" && <span className="rounded-full bg-red-100 px-2 py-1 text-xs text-red-600" title="帳號已停用：不能登入">{employeeStatusLabel(employee.status)}</span>
                            )}
                            {!employee.user_id && (
                              <span className="whitespace-nowrap rounded-full bg-amber-100 px-2 py-1 text-xs text-amber-700" title={canManage ? "還沒有登入帳號：按右邊「⋯」→「寄邀請信」，同仁收信後自設密碼" : "還沒有登入帳號，請 HR 寄邀請信"}>
                                未開通帳號
                              </span>
                            )}
                          </div>
                        </td>
                        {canManage && (
                          <td className="whitespace-nowrap py-2 pl-3 text-right">
                            {/* 只留「⋯」；編輯＝點整列／姓名進內頁。動作的顯示／disabled 規則在 lib/employee-actions.ts */}
                            <div className="flex items-center justify-end gap-1">
                              <ActionMenu
                                label={`${employee.name} 的更多操作`}
                                items={employeeActionsFor(employee, {
                                  isSelf: selfUserId !== null && employee.user_id === selfUserId,
                                  busy: actions.busyId === employee.id,
                                  credentialsLocked: credentialsLockedOf(employee),
                                }).map((spec) => ({
                                  key: spec.key,
                                  label: spec.label,
                                  tone: spec.tone,
                                  disabled: spec.disabled,
                                  title: spec.title,
                                  onSelect: () => actions.run(spec.key, employee),
                                }))}
                              />
                            </div>
                          </td>
                        )}
                      </>
                  </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {profileEmpId && (
        <div id="employee-profile-panel" className="scroll-mt-4">
        <Card>
          <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2 className="text-sm font-medium text-gray-500">My Data 維護</h2>
              <p className="mt-1 font-semibold text-gray-900">{selectedEmployee?.name ?? profileEmpId}</p>
            </div>
            <button onClick={() => setProfileEmpId(null)} className="text-sm text-gray-500 hover:underline">關閉</button>
          </div>
          {!profile ? (
            <Empty>載入 My Data…</Empty>
          ) : (
            <div className="space-y-6">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <div className="rounded-xl bg-slate-50 p-4">
                  <p className="text-xs text-slate-500">內部年資</p>
                  <p className="mt-1 text-2xl font-semibold text-slate-900">{profile.seniority.internalYears ?? "—"}</p>
                </div>
                <div className="rounded-xl bg-blue-50 p-4">
                  <p className="text-xs text-blue-600">職等年資</p>
                  <p className="mt-1 text-2xl font-semibold text-blue-700">{profile.seniority.gradeYears ?? "—"}</p>
                </div>
                <div className="rounded-xl bg-green-50 p-4">
                  <p className="text-xs text-green-600">單位年資</p>
                  <p className="mt-1 text-2xl font-semibold text-green-700">{profile.seniority.unitYears ?? "—"}</p>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-4 rounded-xl bg-slate-50 p-4">
                <div className="flex h-20 w-20 items-center justify-center overflow-hidden rounded-2xl bg-white text-lg font-semibold text-slate-500 ring-1 ring-slate-200">
                  {profile.profile?.photo_url ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={profile.profile.photo_url} alt="員工照片" className="h-full w-full object-cover" />
                  ) : (
                    (selectedEmployee?.name ?? profile.basic.name).slice(0, 1)
                  )}
                </div>
                <div className="flex-1">
                  <p className="text-sm font-medium text-slate-700">員工照片</p>
                  <p className="mt-1 text-xs text-slate-500">{profile.profile?.photo_file_name ?? "尚未上傳"}</p>
                </div>
                <div className="flex flex-wrap gap-2">
                  <label className="cursor-pointer rounded-md border border-slate-300 px-3 py-2 text-sm font-medium text-slate-700">
                    上傳照片
                    <input type="file" accept="image/*" className="hidden" onChange={(event) => { const file = event.target.files?.[0] ?? null; void submitOnce(() => onProfilePhotoFile(file)); }} />
                  </label>
                  {profile.profile?.photo_url && (
                    <button type="button" onClick={() => void submitOnce(removeProfilePhoto)} className="rounded-md border border-red-200 px-3 py-2 text-sm text-red-600">
                      刪除照片
                    </button>
                  )}
                </div>
              </div>

              <Disclosure title={<span className="font-semibold">基本資料與通訊資料</span>} defaultOpen testId="mydata-fields">
              <form onSubmit={(e) => { e.preventDefault(); void submitOnce(() => saveProfileFields(e)); }} className="mt-3 space-y-4">
                <Segmented
                  size="sm"
                  options={[
                    { value: "basic", label: "基本資料" },
                    { value: "contact", label: "通訊資料" },
                  ]}
                  value={profileTab}
                  onChange={setProfileTab}
                  className="w-full md:w-auto"
                  aria-label="My Data 分頁"
                />
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                  {profileFields.map((field) => (
                    <div key={field.key}>
                      <label className={labelCls}>{field.label}</label>
                      <input
                        type={field.type ?? "text"}
                        className={inputCls}
                        value={profileValues[field.key] ?? ""}
                        onChange={(event) => setProfileValues((values) => withMydataChange(values, profileLoaded, field.key, event.target.value))}
                      />
                      {field.key === "gender" && !profileLoaded.gender && <p className="mt-1 text-xs text-gray-400">填證件號碼會自動帶出，可改</p>}
                      {field.key === "nationality" && !(profileValues.nationality ?? "").trim() && (
                        <p className="mt-1 text-xs text-gray-400">外籍請先填國籍才會出現第 2、3 組證件</p>
                      )}
                    </div>
                  ))}
                  {profileTab === "contact" && (
                    <div data-testid="line-binding">
                      <p className={labelCls}>LINE 通知</p>
                      <p className="break-all py-2 text-sm text-gray-700">
                        {profile.profile?.line_user_id ? `已綁定（${profile.profile.line_user_id}）` : "未綁定"}
                      </p>
                      <p className="text-xs text-gray-400">由員工在自己的前台綁定，後台不能改</p>
                    </div>
                  )}
                </div>
                <PrimaryButton type="submit" disabled={profileBusy}>儲存 My Data</PrimaryButton>
              </form>
              </Disclosure>

              <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
                <ProfileSection title="學歷" count={profile.educations.length} adding={showEduForm} onToggleAdd={() => setShowEduForm((open) => !open)}>
                  {showEduForm && (
                    <form onSubmit={(e) => { e.preventDefault(); void submitOnce(() => submitEducation(e)); }} className="mb-3 space-y-3 rounded-xl bg-slate-50 p-3">
                      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                        <input className={inputCls} value={eduDraft.school} onChange={(event) => setEduDraft((draft) => ({ ...draft, school: event.target.value }))} placeholder="學校" />
                        <input className={inputCls} value={eduDraft.degree} onChange={(event) => setEduDraft((draft) => ({ ...draft, degree: event.target.value }))} placeholder="學歷類別" />
                        <input className={inputCls} value={eduDraft.majorCategory} onChange={(event) => setEduDraft((draft) => ({ ...draft, majorCategory: event.target.value }))} placeholder="科系類別" />
                        <input className={inputCls} value={eduDraft.major} onChange={(event) => setEduDraft((draft) => ({ ...draft, major: event.target.value }))} placeholder="科系名稱" />
                        <select className={inputCls} value={eduDraft.studyType} onChange={(event) => setEduDraft((draft) => ({ ...draft, studyType: event.target.value }))}>
                          <option>日間部</option>
                          <option>夜間部</option>
                          <option>其他(進修部或在職專班)</option>
                        </select>
                        <select className={inputCls} value={eduDraft.studyStatus} onChange={(event) => setEduDraft((draft) => ({ ...draft, studyStatus: event.target.value }))}>
                          <option>畢業</option>
                          <option>就學中</option>
                          <option>肄業</option>
                        </select>
                        <input type="date" className={inputCls} value={eduDraft.startDate} onChange={(event) => setEduDraft((draft) => ({ ...draft, startDate: event.target.value }))} />
                        <input type="date" className={inputCls} value={eduDraft.endDate} onChange={(event) => setEduDraft((draft) => ({ ...draft, endDate: event.target.value }))} />
                        <input className={inputCls} value={eduDraft.region} onChange={(event) => setEduDraft((draft) => ({ ...draft, region: event.target.value }))} placeholder="學校所在地區" />
                        <input type="file" className={inputCls} onChange={(event) => setEduProofFile(event.target.files?.[0] ?? null)} />
                        <label className="flex items-center gap-2 text-sm text-gray-600">
                          <input type="checkbox" checked={eduDraft.isHighest} onChange={(event) => setEduDraft((draft) => ({ ...draft, isHighest: event.target.checked }))} />
                          最高學歷
                        </label>
                      </div>
                      <button type="submit" disabled={profileBusy} className="rounded-md border px-3 py-2 text-sm font-medium disabled:opacity-50" style={{ color: "var(--brand)" }}>新增學歷</button>
                    </form>
                  )}
                  <ul className="divide-y divide-gray-100 text-sm">
                    {profile.educations.map((item) => (
                      <li key={item.id} className="flex justify-between gap-3 py-2">
                        <span>
                          {item.school}｜{item.degree ?? "—"}｜{item.major_category ?? "—"}｜{item.major ?? "—"}｜{item.study_type ?? "—"}｜{item.study_status ?? "—"}｜{item.start_date ?? "—"} → {item.end_date ?? "—"}｜{item.region ?? "—"}{item.is_highest ? "｜最高學歷" : ""}
                          {item.proof_url && <a href={item.proof_url} target="_blank" rel="noreferrer" className="ml-2 font-medium" style={{ color: "var(--brand)" }}>證明文件</a>}
                        </span>
                        <span className="flex gap-2">
                          {item.proof_url && <button disabled={profileBusy} onClick={() => void submitOnce(() => deleteEmployeeEducationAttachment(item.id).then(() => loadProfile(profileEmpId)))} className="text-gray-500">刪附件</button>}
                          <button disabled={profileBusy} onClick={() => void submitOnce(() => deleteEmployeeEducation(item.id).then(() => loadProfile(profileEmpId)))} className="text-red-600">刪除</button>
                        </span>
                      </li>
                    ))}
                    {profile.educations.length === 0 && <li className="py-2 text-gray-400">無</li>}
                  </ul>
                </ProfileSection>
                <ProfileSection title="證照" count={profile.certifications.length} adding={showCertForm} onToggleAdd={() => setShowCertForm((open) => !open)}>
                  {showCertForm && (
                    <form onSubmit={(e) => { e.preventDefault(); void submitOnce(() => submitCertification(e)); }} className="mb-3 grid grid-cols-1 gap-2 rounded-xl bg-slate-50 p-3 sm:grid-cols-2">
                      <input className={inputCls} value={certDraft.name} onChange={(event) => setCertDraft((draft) => ({ ...draft, name: event.target.value }))} placeholder="證照名稱" />
                      <input className={inputCls} value={certDraft.issuer} onChange={(event) => setCertDraft((draft) => ({ ...draft, issuer: event.target.value }))} placeholder="發證單位" />
                      <input type="date" className={inputCls} value={certDraft.issuedDate} onChange={(event) => setCertDraft((draft) => ({ ...draft, issuedDate: event.target.value }))} />
                      <input type="date" className={inputCls} value={certDraft.expiryDate} onChange={(event) => setCertDraft((draft) => ({ ...draft, expiryDate: event.target.value }))} />
                      <input type="file" className={inputCls} onChange={(event) => setCertAttachmentFile(event.target.files?.[0] ?? null)} />
                      <button type="submit" disabled={profileBusy} className="rounded-md border px-3 py-2 text-sm font-medium disabled:opacity-50" style={{ color: "var(--brand)" }}>新增證照</button>
                    </form>
                  )}
                  <ul className="divide-y divide-gray-100 text-sm">
                    {profile.certifications.map((item) => (
                      <li key={item.id} className="flex justify-between gap-3 py-2">
                        <span>
                          {item.name}｜{item.issuer ?? "—"}｜{item.issued_date ?? "—"} → {item.expiry_date ?? "—"}
                          {item.attachment_url && <a href={item.attachment_url} target="_blank" rel="noreferrer" className="ml-2 font-medium" style={{ color: "var(--brand)" }}>附件</a>}
                        </span>
                        <span className="flex gap-2">
                          {item.attachment_url && <button disabled={profileBusy} onClick={() => void submitOnce(() => deleteEmployeeCertificationAttachment(item.id).then(() => loadProfile(profileEmpId)))} className="text-gray-500">刪附件</button>}
                          <button disabled={profileBusy} onClick={() => void submitOnce(() => deleteEmployeeCertification(item.id).then(() => loadProfile(profileEmpId)))} className="text-red-600">刪除</button>
                        </span>
                      </li>
                    ))}
                    {profile.certifications.length === 0 && <li className="py-2 text-gray-400">無</li>}
                  </ul>
                </ProfileSection>
                <ProfileSection title="工作經歷" count={profile.workHistory.length} adding={showWorkForm} onToggleAdd={() => setShowWorkForm((open) => !open)}>
                  {showWorkForm && (
                    <form onSubmit={(e) => { e.preventDefault(); void submitOnce(() => submitWorkHistory(e)); }} className="mb-3 grid grid-cols-1 gap-2 rounded-xl bg-slate-50 p-3 sm:grid-cols-2">
                      <input className={inputCls} value={workDraft.company} onChange={(event) => setWorkDraft((draft) => ({ ...draft, company: event.target.value }))} placeholder="公司" />
                      <input className={inputCls} value={workDraft.title} onChange={(event) => setWorkDraft((draft) => ({ ...draft, title: event.target.value }))} placeholder="職稱" />
                      <input type="date" className={inputCls} value={workDraft.startDate} onChange={(event) => setWorkDraft((draft) => ({ ...draft, startDate: event.target.value }))} />
                      <input type="date" className={inputCls} value={workDraft.endDate} onChange={(event) => setWorkDraft((draft) => ({ ...draft, endDate: event.target.value }))} />
                      <textarea className={`${inputCls} sm:col-span-2`} rows={2} value={workDraft.description} onChange={(event) => setWorkDraft((draft) => ({ ...draft, description: event.target.value }))} placeholder="說明" />
                      <button type="submit" disabled={profileBusy} className="rounded-md border px-3 py-2 text-sm font-medium disabled:opacity-50" style={{ color: "var(--brand)" }}>新增經歷</button>
                    </form>
                  )}
                  <ul className="divide-y divide-gray-100 text-sm">
                    {profile.workHistory.map((item) => (
                      <li key={item.id} className="flex justify-between gap-3 py-2">
                        <span className="min-w-0">
                          {item.company}｜{item.title ?? "—"}｜{item.start_date ?? "—"} → {item.end_date ?? "—"}
                          {item.description?.trim() && <p className="mt-0.5 whitespace-pre-wrap break-words text-gray-500">{item.description}</p>}
                        </span>
                        <button disabled={profileBusy} onClick={() => void submitOnce(() => deleteEmployeeWorkHistory(item.id).then(() => loadProfile(profileEmpId)))} className="text-red-600">刪除</button>
                      </li>
                    ))}
                    {profile.workHistory.length === 0 && <li className="py-2 text-gray-400">無</li>}
                  </ul>
                </ProfileSection>
                <ProfileSection title="職務經歷" count={profile.jobHistory.length} adding={showJobForm} onToggleAdd={() => setShowJobForm((open) => !open)}>
                  {showJobForm && (
                    <form onSubmit={(e) => { e.preventDefault(); void submitOnce(() => submitJobHistory(e)); }} className="mb-3 grid grid-cols-1 gap-2 rounded-xl bg-slate-50 p-3 sm:grid-cols-2">
                      <input type="date" className={inputCls} value={jobDraft.effectiveDate} onChange={(event) => setJobDraft((draft) => ({ ...draft, effectiveDate: event.target.value }))} />
                      <select className={inputCls} value={jobDraft.action} onChange={(event) => setJobDraft((draft) => ({ ...draft, action: event.target.value }))}>
                        <option>新進</option>
                        <option>晉升</option>
                        <option>調部門</option>
                        <option>資料調整</option>
                      </select>
                      <SearchableSelect options={departmentOptionsOf(depts)} value={jobDraft.deptId} onChange={(id) => setJobDraft((draft) => ({ ...draft, deptId: id }))} placeholder="輸入單位名稱搜尋" emptyLabel="沿用目前直屬單位" ariaLabel="單位" />
                      <input className={inputCls} value={jobDraft.grade} onChange={(event) => setJobDraft((draft) => ({ ...draft, grade: event.target.value }))} placeholder="職等" />
                      <input className={inputCls} value={jobDraft.title} onChange={(event) => setJobDraft((draft) => ({ ...draft, title: event.target.value }))} placeholder="職稱" />
                      <button type="submit" disabled={profileBusy} className="rounded-md border px-3 py-2 text-sm font-medium disabled:opacity-50" style={{ color: "var(--brand)" }}>新增職務經歷</button>
                    </form>
                  )}
                  {showJobForm && jobDraft.action === "調部門" && (
                    <p className="mb-2 text-xs text-gray-500">
                      這裡只記經歷，不會改員工目前的單位。直接到
                      <Link href={employeeDetailHref(profileEmpId)} className="mx-1 underline">員工資料</Link>
                      改單位，系統會自動記這筆經歷（近期已有生效日相近的同一筆就不重複記），不用填兩次。
                    </p>
                  )}
                  {deptMismatch?.employeeId === profileEmpId && (
                    <p className="mb-2 rounded-md bg-amber-50 px-3 py-2 text-xs text-amber-800" role="status" data-testid="dept-mismatch">
                      已記下調到「{deptMismatch.deptName}」的經歷，但員工資料的單位沒有跟著改。
                      <Link href={employeeDetailHref(profileEmpId)} className="ml-1 font-medium underline">去改單位</Link>
                    </p>
                  )}
                  <ul className="divide-y divide-gray-100 text-sm">
                    {profile.jobHistory.map((item) => (
                      <li key={item.id} className="py-2">
                        {item.effective_date}｜{item.action}｜{item.dept_name ?? (item.dept_id ? deptNameMap.get(item.dept_id) : "—")}｜{item.grade ?? "—"}｜{item.title ?? "—"}
                      </li>
                    ))}
                    {profile.jobHistory.length === 0 && <li className="py-2 text-gray-400">無</li>}
                  </ul>
                </ProfileSection>
              </div>
            </div>
          )}
        </Card>
        </div>
      )}
    </>
  );
}
