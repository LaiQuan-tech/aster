-- 2026-12-27 發薪紀錄（本檔 ＝ sql/0219）。
--
-- 會議 0914：什麼時候發、發多少、現金還是匯款要留紀錄，年底報薪資時每人全年加總。
-- 一筆＝某人某月薪資的一次給付；同月可拆現金＋匯款兩筆。只記「錢怎麼付出去」，不影響薪資計算與定案。
-- 記錯了作廢（voided_at）再重記，不刪除。同一人同月同方式同一天只能有一筆有效紀錄（擋連按兩次）。
-- 未套用時：發薪紀錄與全年加總不能用（API 回 409 migration_required），薪資執行、定案、寄送照舊。可重跑。
-- 只由 API（service role）存取：RLS 開、不給 policy。
BEGIN;

CREATE TABLE IF NOT EXISTS public.payroll_payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants(id),
  employee_id uuid NOT NULL REFERENCES public.employees(id),
  period text NOT NULL,
  payslip_id uuid REFERENCES public.payslips(id),
  paid_on date NOT NULL,
  method text NOT NULL,
  amount numeric(14,2) NOT NULL,
  note text,
  created_by_emp_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  voided_at timestamptz,
  voided_by_emp_id uuid,
  void_reason text
);
DO $$ BEGIN
  ALTER TABLE public.payroll_payments ADD CONSTRAINT payroll_payments_method_chk CHECK (method IN ('cash', 'transfer'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE public.payroll_payments ADD CONSTRAINT payroll_payments_amount_chk CHECK (amount > 0);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE public.payroll_payments ADD CONSTRAINT payroll_payments_period_chk CHECK (period ~ '^\d{4}-(0[1-9]|1[0-2])$');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
CREATE UNIQUE INDEX IF NOT EXISTS payroll_payments_active_uq
  ON public.payroll_payments (tenant_id, employee_id, period, method, paid_on) WHERE voided_at IS NULL;
CREATE INDEX IF NOT EXISTS payroll_payments_period_idx ON public.payroll_payments (tenant_id, period);
CREATE INDEX IF NOT EXISTS payroll_payments_paid_on_idx ON public.payroll_payments (tenant_id, paid_on);

ALTER TABLE public.payroll_payments ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.payroll_payments FROM anon, authenticated;
GRANT ALL ON TABLE public.payroll_payments TO service_role;
DROP TRIGGER IF EXISTS audit_all ON public.payroll_payments;
CREATE TRIGGER audit_all AFTER INSERT OR UPDATE OR DELETE ON public.payroll_payments
  FOR EACH ROW EXECUTE FUNCTION public.audit_row();
DROP TRIGGER IF EXISTS no_hard_delete ON public.payroll_payments;
CREATE TRIGGER no_hard_delete BEFORE DELETE ON public.payroll_payments
  FOR EACH ROW EXECUTE FUNCTION public.forbid_hard_delete();

COMMIT;
