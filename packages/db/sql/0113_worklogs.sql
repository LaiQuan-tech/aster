-- 2026-12-07 打卡結合工作日誌＋每週工作計畫＋面談紀錄（本檔 ＝ sql/0113 ＝ migration 0123；接 0122 ＝ sql/0112）。
--
-- 業主要求：下班打卡提醒寫今日日誌，不寫 → 隔天上班補寫提醒 → 隔天下班最後機會（不寫就選「第三日早上到主管辦公室填寫」）；
-- 連續缺寫超過 2 日由主管安排面談並留紀錄。每週一下班提醒填本週計畫、週二中午推播、週二下班仍未填 → 選「週三早上到主管辦公室」。
--   • work_logs           每人每天一筆日誌（只有當天有上班打卡的日子才要寫，判斷在 API）。
--   • work_plans          每人每週一筆計畫（week_start＝週一）：專案列（代號＋名稱＋工作事項）＋一般待辦。
--   • worklog_interviews  面談紀錄（員工選「至主管辦公室」或每日排程掃到連續缺寫），永久保留。
-- 慣例同 0061_late_reports：tenant_id NOT NULL、RLS 開啟不給 policy（只走 API 的 service role）、audit_all trigger、可重跑。
-- 只有 DDL：模組開關（tenants.features.adminModules.worklog）走程式預設「沒設＝開」，不寫任何資料列。

-- ── work_logs ─────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.work_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants(id),
  employee_id uuid NOT NULL REFERENCES public.employees(id),
  work_date date NOT NULL,
  content text NOT NULL DEFAULT '',
  items jsonb NOT NULL DEFAULT '[]'::jsonb,
  filled_late boolean NOT NULL DEFAULT false,
  filled_in_meeting boolean NOT NULL DEFAULT false,
  submitted_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS work_logs_tenant_emp_date_uq ON public.work_logs (tenant_id, employee_id, work_date);
CREATE INDEX IF NOT EXISTS work_logs_tenant_date_idx ON public.work_logs (tenant_id, work_date);
DO $$ BEGIN
  ALTER TABLE public.work_logs ADD CONSTRAINT work_logs_items_array_chk CHECK (jsonb_typeof(items) = 'array');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE public.work_logs ADD CONSTRAINT work_logs_content_len_chk CHECK (char_length(content) <= 5000);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

ALTER TABLE public.work_logs ENABLE ROW LEVEL SECURITY;
DROP TRIGGER IF EXISTS audit_all ON public.work_logs;
CREATE TRIGGER audit_all AFTER INSERT OR DELETE OR UPDATE ON public.work_logs
  FOR EACH ROW EXECUTE FUNCTION audit_row();

-- ── work_plans ────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.work_plans (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants(id),
  employee_id uuid NOT NULL REFERENCES public.employees(id),
  week_start date NOT NULL,
  project_items jsonb NOT NULL DEFAULT '[]'::jsonb,
  todos jsonb NOT NULL DEFAULT '[]'::jsonb,
  filled_late boolean NOT NULL DEFAULT false,
  filled_in_meeting boolean NOT NULL DEFAULT false,
  submitted_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS work_plans_tenant_emp_week_uq ON public.work_plans (tenant_id, employee_id, week_start);
CREATE INDEX IF NOT EXISTS work_plans_tenant_week_idx ON public.work_plans (tenant_id, week_start);
DO $$ BEGIN
  -- week_start 一律是週一（ISO 星期：1＝週一）。
  ALTER TABLE public.work_plans ADD CONSTRAINT work_plans_week_start_monday_chk CHECK (extract(isodow FROM week_start) = 1);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE public.work_plans ADD CONSTRAINT work_plans_json_array_chk
    CHECK (jsonb_typeof(project_items) = 'array' AND jsonb_typeof(todos) = 'array');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

ALTER TABLE public.work_plans ENABLE ROW LEVEL SECURITY;
DROP TRIGGER IF EXISTS audit_all ON public.work_plans;
CREATE TRIGGER audit_all AFTER INSERT OR DELETE OR UPDATE ON public.work_plans
  FOR EACH ROW EXECUTE FUNCTION audit_row();

-- ── worklog_interviews ────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.worklog_interviews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants(id),
  employee_id uuid NOT NULL REFERENCES public.employees(id),
  kind text NOT NULL,
  ref_dates date[] NOT NULL DEFAULT '{}'::date[],
  "trigger" text NOT NULL,
  status text NOT NULL DEFAULT 'pending',
  manager_emp_id uuid,
  scheduled_at timestamptz,
  note text,
  completed_at timestamptz,
  completed_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
-- 同一件事（同人、同類、同一組日期）只建一次：員工重按「至主管辦公室」、每日掃描重跑都撞這個索引。
-- 取消（cancelled）的不算，取消後可以重建。
CREATE UNIQUE INDEX IF NOT EXISTS worklog_interviews_open_uq ON public.worklog_interviews (tenant_id, employee_id, kind, ref_dates)
  WHERE status <> 'cancelled';
CREATE INDEX IF NOT EXISTS worklog_interviews_tenant_status_idx ON public.worklog_interviews (tenant_id, status);
CREATE INDEX IF NOT EXISTS worklog_interviews_tenant_emp_idx ON public.worklog_interviews (tenant_id, employee_id);
DO $$ BEGIN
  ALTER TABLE public.worklog_interviews ADD CONSTRAINT worklog_interviews_kind_chk CHECK (kind IN ('daily', 'weekly'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE public.worklog_interviews ADD CONSTRAINT worklog_interviews_trigger_chk CHECK ("trigger" IN ('chose_office', 'overdue_2days'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE public.worklog_interviews ADD CONSTRAINT worklog_interviews_status_chk
    CHECK (status IN ('pending', 'scheduled', 'done', 'cancelled'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

ALTER TABLE public.worklog_interviews ENABLE ROW LEVEL SECURITY;
DROP TRIGGER IF EXISTS audit_all ON public.worklog_interviews;
CREATE TRIGGER audit_all AFTER INSERT OR DELETE OR UPDATE ON public.worklog_interviews
  FOR EACH ROW EXECUTE FUNCTION audit_row();
