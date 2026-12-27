/**
 * 專案筆記本＋專案明細每月備份 — client＋型別。
 * 後端：apps/api/src/routes/project-notebook.ts、project-backups.ts
 * （型別手抄自 services/project-notebook.ts／project-backup.ts）。
 */
import { apiFetch } from "./api-client";

// ── 專案筆記本 ──────────────────────────────────────────────────────────────

export type NotebookEventKind =
  | "contract" | "billed" | "invoiced" | "received"
  | "disbursement" | "share" | "note" | "status";

export interface NotebookEvent {
  key: string;
  kind: NotebookEventKind;
  date: string;
  title: string;
  detail: string | null;
  amount: number | null;
  actorName: string | null;
}

export interface NotebookNote {
  id: string;
  body: string;
  createdByEmpId: string | null;
  createdByName: string | null;
  createdAt: string;
}

export interface ProjectNotebook {
  summary: {
    contractTotal: number;
    billedTotal: number;
    invoicedTotal: number;
    receivedTotal: number;
    unreceivedTotal: number;
    disbursedTotal: number;
    subcontractTotal: number;
    subcontractPaidTotal: number;
    noteCount: number;
    eventCount: number;
  };
  events: NotebookEvent[];
  notes: NotebookNote[];
  /** false＝sql/0207 未套用，記事待開通。 */
  notesAvailable: boolean;
  access: { finance: boolean; bonus: boolean; contractDocs: boolean };
}

export function getProjectNotebook(projectId: string) {
  return apiFetch<ProjectNotebook>(`/projects/${encodeURIComponent(projectId)}/notebook`);
}

export function addProjectNote(projectId: string, body: string) {
  return apiFetch<{ note: { id: string } }>(`/projects/${encodeURIComponent(projectId)}/notes`, {
    method: "POST",
    body: JSON.stringify({ body }),
  });
}

export function deleteProjectNote(projectId: string, noteId: string) {
  return apiFetch<{ ok: boolean }>(
    `/projects/${encodeURIComponent(projectId)}/notes/${encodeURIComponent(noteId)}`,
    { method: "DELETE" },
  );
}

// ── 專案明細每月備份 ────────────────────────────────────────────────────────

export interface ProjectBackupFile {
  name: string;
  path: string;
  kind: "xlsx" | "json" | "manifest";
  bytes: number;
  sha256: string;
}

export interface ProjectBackupRecord {
  id: string;
  period: string;
  trigger: "auto" | "manual";
  createdByEmpId: string | null;
  createdByName: string | null;
  status: "running" | "complete" | "failed";
  scope: string;
  projectCount: number;
  totalRows: number;
  totalBytes: number;
  rowCounts: Record<string, number>;
  files: ProjectBackupFile[];
  error: string | null;
  createdAt: string;
  completedAt: string | null;
}

export function listProjectBackups() {
  return apiFetch<{ available: boolean; records: ProjectBackupRecord[] }>("/project-backups");
}

/** 手動立即備份（管理員）。每次都新增一筆紀錄，不覆蓋舊備份。 */
export function runProjectBackupNow() {
  return apiFetch<{ record: ProjectBackupRecord }>("/project-backups/run", { method: "POST", body: "{}" });
}

export interface ProjectBackupView {
  record: ProjectBackupRecord;
  generatedAt: string | null;
  projects: Array<{
    id: string;
    code: string | null;
    name: string;
    fiscalYear: number | null;
    status: string;
    contractTotal: number;
    billedTotal: number;
    receivedTotal: number;
    disbursedTotal: number;
    noteCount: number;
  }>;
  rowCounts: Record<string, number>;
}

/** 調出舊備份檢視（備份當下的專案清單，不必下載檔案）。 */
export function viewProjectBackup(id: string) {
  return apiFetch<ProjectBackupView>(`/project-backups/${encodeURIComponent(id)}/view`);
}

export async function openProjectBackupFile(id: string, name: string): Promise<void> {
  const { url } = await apiFetch<{ url: string; expiresIn: number }>(
    `/project-backups/${encodeURIComponent(id)}/files/${encodeURIComponent(name)}/url`,
  );
  window.open(url, "_blank", "noopener");
}
