/**
 * 後台工作日誌（2026-12-07）API：日誌列表、每週計畫、面談紀錄。
 * 權限：老闆／HR／platform_admin 看全部；主管只看所轄部門；其他人 403（見 apps/api/src/routes/worklogs.ts）。
 */
import { apiFetch } from "./api-client";
import type { WorkLog, WorkPlan, WorklogInterview } from "./worklog";

export interface AdminWorklogRow {
  employee_id: string;
  employee_code: string | null;
  employee_name: string;
  dept_name: string | null;
  work_date: string;
  required: boolean;
  log: WorkLog | null;
}

export interface AdminWorkPlanRow {
  employee_id: string;
  employee_code: string | null;
  employee_name: string;
  dept_name: string | null;
  required: boolean;
  plan: WorkPlan | null;
}

function qs(params: Record<string, string | undefined>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v) sp.set(k, v);
  const s = sp.toString();
  return s ? `?${s}` : "";
}

export function getAdminWorklogs(params: { from: string; to: string; empId?: string; deptId?: string }) {
  return apiFetch<{ rows: AdminWorklogRow[] }>(`/worklogs${qs(params)}`);
}

export function getAdminWorkPlans(params: { weekStart: string; deptId?: string }) {
  return apiFetch<{ rows: AdminWorkPlanRow[] }>(`/work-plans${qs(params)}`);
}

export function getWorklogInterviews(status?: WorklogInterview["status"]) {
  return apiFetch<{ interviews: WorklogInterview[] }>(`/worklog-interviews${qs({ status })}`);
}

export function patchWorklogInterview(
  id: string,
  body: { status?: WorklogInterview["status"]; scheduled_at?: string | null; note?: string | null },
) {
  return apiFetch<{ interview: WorklogInterview }>(`/worklog-interviews/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify(body),
  });
}
