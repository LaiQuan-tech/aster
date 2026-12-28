-- 2026-12-28 效能索引第三批。只有 create index if not exists，可重跑；不改任何資料與欄位。表都很小，不用 concurrently。
--
-- 每一條都對過 migrations／sql／schema：欄位存在，而且沒有開頭欄位相同的既有索引可用
--（既有的唯一索引開頭是 project_id、subcontract_id、tenant_id+employee_id，下列查詢用不到）。

-- 待簽核清單、待辦數：只含還沒簽的關卡。
create index if not exists approval_steps_tenant_pending_idx
  on public.approval_steps (tenant_id) where decision = 'pending';

-- 申請單附件（清單、核准前的附件必要檢查）。
create index if not exists request_attachments_tenant_request_idx
  on public.request_attachments (tenant_id, request_id);

-- 放款分攤：由放款單查、由專案查。
create index if not exists disbursement_allocations_tenant_disbursement_idx
  on public.disbursement_allocations (tenant_id, disbursement_id);
create index if not exists disbursement_allocations_tenant_project_idx
  on public.disbursement_allocations (tenant_id, project_id);

-- 某員工參與的專案。
create index if not exists project_members_tenant_employee_idx
  on public.project_members (tenant_id, employee_id);

-- 某月全部薪資單（發薪頁、月結檢查、集團總覽）。
create index if not exists payslips_tenant_period_idx
  on public.payslips (tenant_id, period);

-- 通知去重（同類型、近 62 天）。
create index if not exists notifications_tenant_type_created_idx
  on public.notifications (tenant_id, type, created_at);

-- 由放款單查外包付款。
create index if not exists project_subcontract_payments_tenant_disbursement_idx
  on public.project_subcontract_payments (tenant_id, disbursement_id);
