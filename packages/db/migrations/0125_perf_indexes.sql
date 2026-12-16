-- 2026-12-16 效能索引（本檔 ＝ sql/0115 ＝ migration 0125；接 0124 ＝ sql/0114）。
--
-- 1. leave_requests 原本只有 (tenant_id, settled_period)。API 74 個查詢點幾乎都是
--    tenant + employee + kind/status + start_at/end_at 區間（加班重疊判斷、額度檢查、ESS 查自己的單）：
--    (tenant_id, employee_id, start_at) 涵蓋「某員工某段期間」；不做 deleted_at partial，
--    約 1/3 的查詢不帶 deleted_at is null，partial 會用不到。
-- 2. 跨員工的列表／核准匣／結算（tenant + kind + status + 期間，不帶 employee）：
--    (tenant_id, kind, status, start_at)。
-- 3. 通知派送每 5 分鐘跨租戶 status='pending' order by created_at limit N：
--    partial index 只含待寄的少數列。
--
-- 只有 create index if not exists，可重跑。表都很小（數千筆），不用 concurrently。
create index if not exists leave_requests_tenant_employee_start_idx
  on public.leave_requests (tenant_id, employee_id, start_at);
create index if not exists leave_requests_tenant_kind_status_start_idx
  on public.leave_requests (tenant_id, kind, status, start_at);
create index if not exists notifications_pending_created_idx
  on public.notifications (created_at) where status = 'pending';
