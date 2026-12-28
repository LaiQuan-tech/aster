/**
 * 專案明細頁（/admin/projects/[id]）的資料載入（2026-12-26 效能；測試在 __tests__/project-detail-load.test.ts）。
 *
 *   - 不需要先知道權限的請求跟 GET /projects/:id 同時發；要看 access／kind 才知道該不該打的
 *     （合約、客戶名冊、申請單版本、每期分潤、母案清單）等 detail 回來再發，沒權限的人照舊不會打到 403。
 *   - detail 失敗一律以它的錯誤為準（例如 404），不會被並行的其他請求搶先。
 *   - 存檔後重新載入（傳 `reuse`）：公司、專案設定、/me 沿用上次成功的那份；金額、請款期程、副委託、
 *     分潤、合約、成員、文件每次都重抓，廠商也重抓（剛在別處新增的廠商，存檔後要對得上）。上次沒抓成功的（設定、/me 容許失敗）會再試一次。
 *   - 只改專案欄位（傳 `keep`＝目前畫面上那份）：專案、成員分潤、合約、期程、副委託、每期分潤照樣重抓
 *     （金額要跟同一時間的專案對得起來）；文件、異動史、名冊、廠商、客戶、母案清單、申請單版本沿用。
 *     重抓回來的權限或案型跟原本不同＝看得到的東西變了，整份重抓。
 */
import type { Department } from "./admin-api";
import { getDepartmentsCached, getEmployeesCached } from "./directory-cache";
import { listVendors } from "./company-api";
import type { Me } from "./ess-api";
import { getMeCached } from "./ess-state";
import { getContracts, getProjectAdjustments, getProjectDocuments, getProjectMembers } from "./projects-api";
import {
  getBillingSchedule,
  getBillingShares,
  getP3SettingsLite,
  getProjectDetail,
  getProjectSubcontracts,
  listApplicationVersions,
  listClients,
  listCompanies,
  listProjectsExt,
  loadContractsForProjectAccess,
  type BillingScheduleExt,
  type Client,
  type Company,
  type ProjectListItem,
  type SubcontractsResponse,
} from "./projects-ext-api";

export interface ProjectDetailReuse {
  companies: { companies: Company[] };
  settings: Awaited<ReturnType<typeof getP3SettingsLite>> | null;
  me: Me | null;
}

/** 只改專案欄位時沿用的部分（目前畫面上那份）。 */
export interface ProjectDetailKeep {
  detail: Awaited<ReturnType<typeof getProjectDetail>>;
  adjustments: Awaited<ReturnType<typeof getProjectAdjustments>>;
  documents: Awaited<ReturnType<typeof getProjectDocuments>>;
  departments: Awaited<ReturnType<typeof getDepartmentsCached>>;
  employees: Awaited<ReturnType<typeof getEmployeesCached>>;
  vendors: Awaited<ReturnType<typeof listVendors>>;
  mains: { projects: ProjectListItem[] };
  clients: { clients: Client[] };
  versions: Awaited<ReturnType<typeof listApplicationVersions>> | null;
}

const realApi = {
  getProjectDetail,
  getProjectMembers,
  getProjectAdjustments,
  getProjectDocuments,
  getContracts,
  getBillingSchedule,
  getProjectSubcontracts,
  getDepartments: getDepartmentsCached,
  getEmployees: getEmployeesCached,
  listVendors,
  listCompanies,
  getP3SettingsLite,
  listProjectsExt,
  listClients,
  getMe: getMeCached,
  listApplicationVersions,
  getBillingShares,
};
export type ProjectDetailApi = typeof realApi;

/** 先發出、晚點才 await 的請求：中途丟錯時不留 unhandled rejection（真正 await 時照樣會丟）。 */
function started<T>(p: Promise<T>): Promise<T> {
  p.catch(() => {});
  return p;
}

interface LoadOptions {
  emptySchedule: () => BillingScheduleExt;
  emptySubcontracts: () => SubcontractsResponse;
  reuse?: ProjectDetailReuse | null;
  keep?: ProjectDetailKeep | null;
  api?: ProjectDetailApi;
}

export type ProjectDetailData = Awaited<ReturnType<typeof loadAll>>;

export async function loadProjectDetailData(projectId: string, opts: LoadOptions): Promise<ProjectDetailData> {
  const res = await loadAll(projectId, opts);
  const before = opts.keep?.detail;
  if (!before) return res;
  const same = before.project.kind === res.detail.project.kind && JSON.stringify(before.access) === JSON.stringify(res.detail.access);
  return same ? res : loadAll(projectId, { ...opts, keep: null });
}

async function loadAll(projectId: string, opts: LoadOptions) {
  const api = opts.api ?? realApi;
  const reuse = opts.reuse ?? null;
  const keep = opts.keep ?? null;
  const detailP = api.getProjectDetail(projectId);
  const independent = started(
    Promise.all([
      api.getProjectMembers(projectId),
      keep?.adjustments ?? api.getProjectAdjustments(projectId),
      keep?.documents ?? api.getProjectDocuments(projectId),
      api.getBillingSchedule(projectId).catch(() => opts.emptySchedule()),
      api.getProjectSubcontracts(projectId).catch(() => opts.emptySubcontracts()),
      // GET /departments 目前仍是 requireHrAdmin（routes/departments.ts 不在 WP5 範圍）。
      // 會計進得來這一頁，但拿不到部門清單——整頁不該因此掛掉，「所屬部門」下拉空著就好。
      keep?.departments ?? api.getDepartments().catch(() => ({ departments: [] as Department[] })),
      keep?.employees ?? api.getEmployees(),
      keep?.vendors ?? api.listVendors(),
      reuse ? reuse.companies : api.listCompanies(),
      reuse?.settings ?? api.getP3SettingsLite().catch(() => null),
      reuse?.me ?? api.getMe().catch(() => null),
    ]),
  );
  // access 由 detail 回應決定；先取得它，避免非 finance 使用者先打合約 API 收到 403，
  // 進而讓整頁 Promise.all 失敗。
  const detail = await detailP;
  const [
    [members, adjustments, documents, schedule, subcontracts, departments, employees, vendors, companies, settings, me],
    contracts,
    mains,
    clients,
    versions,
    shares,
  ] = await Promise.all([
    independent,
    loadContractsForProjectAccess(detail.access.finance, () => api.getContracts(projectId)),
    // 補母案的下拉：只要主案（後端 ?kind=main）；主案本身不顯示這個下拉，就不必抓。
    // 失敗不該讓整頁掛掉，下拉空著就好。
    keep ? keep.mains : detail.project.kind === "main"
      ? { projects: [] as ProjectListItem[] }
      : api.listProjectsExt({ includeArchived: true, kinds: ["main"] }).catch(() => ({ projects: [] as ProjectListItem[] })),
    // 客戶名冊只有可編輯申請單的人需要；讀不到就退回專案帶的 client。
    keep ? keep.clients : detail.access.finance ? api.listClients().catch(() => ({ clients: [] as Client[] })) : { clients: [] as Client[] },
    // 申請單版本（finance 才看得到；讀不到或 migration 未套用＝隱藏版本 UI）。
    keep ? keep.versions : detail.access.finance ? api.listApplicationVersions(projectId).catch(() => null) : null,
    // 每期款獎金分潤：只有 finance ∧ bonus ∧ profit 的人才打（其他人後端 403，不送請求）。
    detail.access.billingShares ? api.getBillingShares(projectId).catch(() => null) : null,
  ]);
  return {
    detail, members, adjustments, documents, contracts, schedule, subcontracts, departments, employees,
    vendors, companies, settings, mains, clients, me, versions, shares,
    reuse: { companies, settings, me } satisfies ProjectDetailReuse,
  };
}
