-- 2026-12-27 特休到期處理紀錄（本檔 ＝ sql/0204；接 sql/0203）。
--
-- 特休年度終結或離職時沒休完的時數，由人資逐筆決定怎麼處理（services/annual-leave-expiry.ts）：
--   payout  折發工資（勞基法 §38 IV）→ 同時建一筆 payroll_adjustments，下次薪資執行帶入
--   defer   勞雇雙方同意延到下一年度 → 加到下一年度餘額桶的 deferred（只能延一次）
--   dismiss 不需處理（例：上線前已休完、已在系統外給付）→ 只留紀錄與原因
-- 同一個餘額桶同時間只能有一筆有效紀錄（cancelled_at IS NULL），防止重複折現。
-- 未套用時 API 回 409 migration_required，其他功能不受影響。可重跑。
-- 只由 API（service role）存取：RLS 開、不給 policy。
BEGIN;

CREATE TABLE IF NOT EXISTS public.annual_leave_settlements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants(id),
  employee_id uuid NOT NULL REFERENCES public.employees(id),
  balance_id uuid NOT NULL REFERENCES public.leave_balances(id),
  period_start date NOT NULL,
  period_end date NOT NULL,
  due_date date NOT NULL,
  action text NOT NULL,
  hours numeric(8,2) NOT NULL,
  daily_wage numeric(12,4),
  amount numeric(12,2),
  payroll_period text,
  adjustment_id uuid,
  deferred_balance_id uuid REFERENCES public.leave_balances(id),
  note text,
  created_by_emp_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  cancelled_at timestamptz,
  cancelled_by_emp_id uuid
);
DO $$ BEGIN
  ALTER TABLE public.annual_leave_settlements ADD CONSTRAINT annual_leave_settlements_action_chk
    CHECK (action IN ('payout', 'defer', 'dismiss'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE public.annual_leave_settlements ADD CONSTRAINT annual_leave_settlements_hours_chk CHECK (hours > 0);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
CREATE UNIQUE INDEX IF NOT EXISTS annual_leave_settlements_active_uq
  ON public.annual_leave_settlements (balance_id) WHERE cancelled_at IS NULL;
CREATE INDEX IF NOT EXISTS annual_leave_settlements_tenant_idx
  ON public.annual_leave_settlements (tenant_id, created_at DESC);

ALTER TABLE public.annual_leave_settlements ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.annual_leave_settlements FROM anon, authenticated;
GRANT ALL ON TABLE public.annual_leave_settlements TO service_role;
DROP TRIGGER IF EXISTS audit_all ON public.annual_leave_settlements;
CREATE TRIGGER audit_all AFTER INSERT OR UPDATE OR DELETE ON public.annual_leave_settlements
  FOR EACH ROW EXECUTE FUNCTION public.audit_row();

COMMIT;
