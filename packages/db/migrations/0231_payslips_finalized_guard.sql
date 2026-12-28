-- 2026-12-28 薪資執行不可把剛定案的薪資單蓋回草稿（本檔 ＝ sql/0231 ＝ migration 0231；可重跑）。
--
-- 會改到已定案薪資單的正規流程只有三個，全部是「只改狀態或寄送紀錄、不改金額」，本檔都不影響：
--   • 解鎖月份：payroll-period.revertFinalizedPayslips（status finalized → draft）
--   • 定案後複查不過、自動退回：POST /payslips/:id/finalize 的 revertToDraft（同上）
--   • 寄薪資條：payslip-mail（sent_at／sent_to／updated_at）
-- 擋的是薪資執行（POST /payroll/run）的寫入：
--   • INSERT … ON CONFLICT：同一人同一月已有定案的薪資單 → 略過那一列（其他人照寫）。先鎖住那一列再看狀態，
--     所以「另一個人正在定案、還沒寫完」也擋得住。
--   • UPDATE 改到已定案那張的金額或明細 → 報錯。要重算請先解鎖（退回草稿）。
CREATE OR REPLACE FUNCTION public.payslips_skip_finalized_insert()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_status text;
BEGIN
  SELECT p.status INTO v_status
  FROM public.payslips p
  WHERE p.tenant_id = NEW.tenant_id AND p.employee_id = NEW.employee_id AND p.period = NEW.period
  FOR UPDATE;
  IF v_status = 'finalized' THEN
    RETURN NULL;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.payslips_guard_finalized_amounts()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF OLD.status = 'finalized' AND (
       NEW.base IS DISTINCT FROM OLD.base
    OR NEW.overtime_pay IS DISTINCT FROM OLD.overtime_pay
    OR NEW.night_pay IS DISTINCT FROM OLD.night_pay
    OR NEW.attendance_bonus IS DISTINCT FROM OLD.attendance_bonus
    OR NEW.gross IS DISTINCT FROM OLD.gross
    OR NEW.breakdown IS DISTINCT FROM OLD.breakdown
    OR NEW.employee_id IS DISTINCT FROM OLD.employee_id
    OR NEW.period IS DISTINCT FROM OLD.period
  ) THEN
    RAISE EXCEPTION 'payslip_finalized: 已定案的薪資單不能改金額，請先解鎖（退回草稿）再重算'
      USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.payslips_skip_finalized_insert() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.payslips_guard_finalized_amounts() FROM PUBLIC;

DROP TRIGGER IF EXISTS payslips_skip_finalized_insert ON public.payslips;
CREATE TRIGGER payslips_skip_finalized_insert
  BEFORE INSERT ON public.payslips
  FOR EACH ROW EXECUTE FUNCTION public.payslips_skip_finalized_insert();

DROP TRIGGER IF EXISTS payslips_guard_finalized_amounts ON public.payslips;
CREATE TRIGGER payslips_guard_finalized_amounts
  BEFORE UPDATE ON public.payslips
  FOR EACH ROW EXECUTE FUNCTION public.payslips_guard_finalized_amounts();

-- 還原：
--   DROP TRIGGER IF EXISTS payslips_skip_finalized_insert ON public.payslips;
--   DROP TRIGGER IF EXISTS payslips_guard_finalized_amounts ON public.payslips;
--   DROP FUNCTION IF EXISTS public.payslips_skip_finalized_insert();
--   DROP FUNCTION IF EXISTS public.payslips_guard_finalized_amounts();
