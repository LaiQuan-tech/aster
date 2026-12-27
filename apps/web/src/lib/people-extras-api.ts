/**
 * WP8「人員／公告／通知」的 client＋型別（W5、W6、M8、M10、M13）。
 *
 * 對應後端：
 *   apps/api/src/routes/duty-rosters.ts             值日／總機輪播（M8）
 *   apps/api/src/routes/profile-change-requests.ts  員工改資料審核（W6）
 *   apps/api/src/routes/announcements.ts            年度篩選＋簽收分母（M10／W5）
 *   apps/api/src/routes/preferences.ts              通知通道偏好（M13，既有端點）
 *
 * 新功能一律開新的 lib/<feature>-api.ts，不擠 admin-api.ts（見計畫 §3.4 檔案互斥原則）。
 * 型別是手抄的：web 與 api 是各自的 build 邊界。
 */
import { apiFetch } from "./api-client";
import { prepareUploadFile } from "./upload-prep";

/* --------------------------------------------------- 值日／總機輪播 M8 -- */

export type DutyType = "duty" | "reception";

export const DUTY_LABEL: Record<DutyType, string> = {
  duty: "值日",
  reception: "總機",
};

export interface DutyRoster {
  id: string;
  duty_type: DutyType;
  work_date: string;
  employee_id: string;
  batch_id: string | null;
  note: string | null;
  employeeName: string | null;
}

export function listDutyRosters(params: { from: string; to: string; dutyType?: DutyType }) {
  const qs = new URLSearchParams({ from: params.from, to: params.to });
  if (params.dutyType) qs.set("dutyType", params.dutyType);
  return apiFetch<{ from: string; to: string; rosters: DutyRoster[] }>(`/duty-rosters?${qs}`);
}

export function generateDutyRoster(body: {
  dutyType: DutyType;
  participantEmpIds: string[];
  from: string;
  to: string;
  replaceExisting?: boolean;
  startEmpId?: string;
}) {
  return apiFetch<{
    batchId: string | null;
    created: number;
    skipped: number;
    replaced: number;
    workdays: number;
  }>("/duty-rosters/generate", { method: "POST", body: JSON.stringify(body) });
}

export function updateDutyRoster(id: string, body: { employeeId?: string; note?: string | null }) {
  return apiFetch<{ roster: DutyRoster }>(`/duty-rosters/${id}`, {
    method: "PATCH",
    body: JSON.stringify(body),
  });
}

export function deleteDutyRoster(id: string) {
  return apiFetch<{ id: string }>(`/duty-rosters/${id}`, { method: "DELETE" });
}

export interface DutyToday {
  date: string;
  duty: { employeeId: string; name: string | null } | null;
  reception: { employeeId: string; name: string | null } | null;
}

export function getDutyToday() {
  return apiFetch<DutyToday>("/duty-rosters/today");
}

/* --------------------------------------------- 員工改資料審核 W6 -- */

export type ProfileChangeStatus = "pending" | "approved" | "rejected";

export interface ProfileChangeField {
  column: string;
  label: string;
  from: unknown;
  to: unknown;
}

export interface ProfileChangeRequest {
  id: string;
  employee_id: string;
  requested_by_emp_id: string | null;
  status: ProfileChangeStatus;
  reviewed_by_emp_id: string | null;
  reviewed_at: string | null;
  review_comment: string | null;
  created_at: string;
  employeeName: string | null;
  reviewedByName: string | null;
  fields: ProfileChangeField[];
}

/**
 * HR 拿全部；一般員工只拿到自己的（後端依角色過濾）。ESS 橫幅帶 `{ scope: "mine" }`：
 * 不論角色都只回自己的待審異動（HR 帳號在員工端不再看到別人的電話地址）；後台不帶。
 */
export function listProfileChangeRequests(
  status: ProfileChangeStatus | "all" = "pending",
  opts: { scope?: "mine" } = {},
) {
  const scope = opts.scope ? `&scope=${opts.scope}` : "";
  return apiFetch<{ requests: ProfileChangeRequest[] }>(
    `/profile-change-requests?status=${status}${scope}`,
  );
}

export function approveProfileChange(id: string, comment?: string) {
  return apiFetch<{ id: string; status: "approved"; applied: string[] }>(
    `/profile-change-requests/${id}/approve`,
    { method: "POST", body: JSON.stringify(comment ? { comment } : {}) },
  );
}

export function rejectProfileChange(id: string, reason: string) {
  return apiFetch<{ id: string; status: "rejected" }>(`/profile-change-requests/${id}/reject`, {
    method: "POST",
    body: JSON.stringify({ reason }),
  });
}

/* ------------------------------------------- 公告年度篩選／簽收分母 M10／W5 -- */

export interface AnnouncementListItem {
  id: string;
  tenant_id: string;
  title: string;
  body: string;
  audience: string | null;
  created_by: string | null;
  current_version_id: string | null;
  created_at: string;
  updated_at: string | null;
  requires_signature: boolean;
  version_no: number | null;
  /** 我第一次查閱現行版的時間；null＝尚未查閱。 */
  viewed_at?: string | null;
  /** 我按「我已看過」的時間；null＝還沒打勾。 */
  checked_at?: string | null;
  /** false／沒有＝後端資料庫更新 0218 未套用，不顯示打勾。 */
  can_check?: boolean;
  attachments?: AnnouncementFile[];
  /** 人資開放給員工看的「簽完名的掃描檔」。 */
  signed_sheets?: AnnouncementFile[];
}

export interface AnnouncementFile {
  id: string;
  fileName: string;
  sizeBytes: number;
}

/** 員工本人打勾「我已看過」（後端只記第一次）。 */
export function checkAnnouncement(versionId: string) {
  return apiFetch<{ versionId: string; checkedAt: string }>(`/announcement-versions/${versionId}/check`, { method: "POST" });
}

/** 開啟附加檔／簽名掃描檔：分頁在點擊當下就開，避免被瀏覽器當彈出視窗擋掉。 */
export async function openAnnouncementFile(kind: "attachment" | "sheet", id: string): Promise<void> {
  const tab = window.open("", "_blank");
  if (tab) tab.opener = null;
  try {
    const { url } = await apiFetch<{ url: string }>(`/${kind === "attachment" ? "announcement-attachments" : "announcement-sheets"}/${id}/open`);
    if (tab) tab.location.href = url;
    else window.location.assign(url);
  } catch (err) {
    tab?.close();
    throw err;
  }
}

export function getAnnouncementAttachments(versionId: string) {
  return apiFetch<{ attachments: Array<AnnouncementFile & { uploadedAt: string }> }>(`/announcement-versions/${versionId}/attachments`);
}

/** 上傳公告附加檔（單檔 3 MB 以內；照片會先壓縮）。 */
export async function uploadAnnouncementAttachment(versionId: string, file: File) {
  const ready = await prepareUploadFile(file);
  const dataBase64 = await new Promise<string>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(",")[1] ?? "");
    r.onerror = () => reject(new Error("讀取檔案失敗"));
    r.readAsDataURL(ready);
  });
  return apiFetch<{ id: string; fileName: string }>(`/announcement-versions/${versionId}/attachments`, {
    method: "POST",
    body: JSON.stringify({ fileName: ready.name, contentType: ready.type || "application/octet-stream", dataBase64 }),
  });
}

export function removeAnnouncementAttachment(id: string) {
  return apiFetch<{ id: string }>(`/announcement-attachments/${id}`, { method: "DELETE" });
}

export function setSheetEmployeeVisible(sheetId: string, employeeVisible: boolean) {
  return apiFetch<{ id: string; employeeVisible: boolean }>(`/announcement-sheets/${sheetId}`, {
    method: "PATCH",
    body: JSON.stringify({ employeeVisible }),
  });
}

/** `/announcements?year=&month=`（租戶時區歸年）。都不帶＝全部。 */
export function listAnnouncementsBy(params: { year?: number | null; month?: number | null } = {}) {
  const qs = new URLSearchParams();
  if (params.year) qs.set("year", String(params.year));
  if (params.month) qs.set("month", String(params.month).padStart(2, "0"));
  const suffix = qs.toString() ? `?${qs}` : "";
  return apiFetch<{ announcements: AnnouncementListItem[] }>(`/announcements${suffix}`);
}

export function getAnnouncementYears() {
  return apiFetch<{ years: number[] }>("/announcements/years");
}

/**
 * 發佈公告（含「需簽收」旗標）。admin-api 的 createAnnouncement 只收標題與內文，
 * 但 W5 的整套分母都建立在「發佈當下就 seed 待簽列」，旗標必須能從後台勾。
 * `seeded`＝這次建出的待簽列數（＝當時的在職員工數）。
 */
export function publishAnnouncement(body: {
  title: string;
  body: string;
  audience?: string;
  requiresSignature?: boolean;
  isAdverseChange?: boolean;
  effectiveFrom?: string;
  changeNote?: string;
}) {
  return apiFetch<{ id: string; versionId: string; versionNo: number; seeded: number }>(
    "/announcements",
    { method: "POST", body: JSON.stringify(body) },
  );
}

export interface AnnouncementAckRow {
  id: string;
  employee_id: string;
  kind: "consent_to_change" | "accept_on_hire";
  viewed_at: string | null;
  signed_at: string | null;
  signature_sheet_id: string | null;
  note: string | null;
}

/** GET /announcements/:id/acknowledgements（多回 W5 的在職分母）。 */
export function getAnnouncementAckSummary(id: string, versionId?: string) {
  return apiFetch<{
    versionId: string | null;
    signed: AnnouncementAckRow[];
    pending: AnnouncementAckRow[];
    consentRate: { signed: number; total: number } | null;
    /** 在職員工數＝「20 個人 5 個沒簽」的那個 20。 */
    activeEmployeeCount: number;
    /** 員工線上打勾盤點（只列在職者的「還沒勾」）；null＝後端未支援。 */
    checks?: { checked: Array<{ employeeId: string; checkedAt: string }>; unchecked: string[] } | null;
  }>(`/announcements/${id}/acknowledgements${versionId ? `?versionId=${versionId}` : ""}`);
}

/** 對既有版本補建待簽列（上線一次性；不需簽收的版本回 409）。 */
export function seedAnnouncementAcks(id: string, versionId?: string) {
  return apiFetch<{ versionId: string; seeded: number; activeEmployeeCount: number }>(
    `/announcements/${id}/acknowledgements/seed`,
    { method: "POST", body: JSON.stringify(versionId ? { versionId } : {}) },
  );
}

/* ------------------------------------------------------ 通知通道偏好 M13 -- */

export const NOTIFY_CHANNELS_KEY = "notify.channels.v1";

/** 只有明示 false 才停送；沒設過＝依系統預設投遞。 */
export interface NotifyChannelPrefs {
  email?: boolean;
  line?: boolean;
}

export async function getNotifyChannels(): Promise<NotifyChannelPrefs> {
  const res = await apiFetch<{ preference: { value: NotifyChannelPrefs | null } }>(
    `/preferences/${NOTIFY_CHANNELS_KEY}`,
  );
  const value = res.preference?.value;
  return value && typeof value === "object" ? value : {};
}

export function putNotifyChannels(value: NotifyChannelPrefs) {
  return apiFetch<{ preference: { value: NotifyChannelPrefs } }>(
    `/preferences/${NOTIFY_CHANNELS_KEY}`,
    { method: "PUT", body: JSON.stringify({ value }) },
  );
}
