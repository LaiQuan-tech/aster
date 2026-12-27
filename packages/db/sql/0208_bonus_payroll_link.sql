-- 2026-12-27 季獎金撥入當月薪資（業主政策：專案分潤在每一季獎金結算時
-- 撥款到員工的當月薪資當中，不是獨立給付、不是另外開匯款單）。
--
-- 獎金批次發放（bonus_runs approved → paid）當下，API 把每位員工在每個
-- 專案的金額寫成一筆薪資加減項（payroll_adjustments，課稅進應發），
-- 薪資執行自動併進該月薪資單，明細看得到專案來源。本檔給加減項加
-- 來源欄位，讓連動可追溯、可防重複：
--   • bonus_run_id：來自哪一批季獎金（手動加減項為 NULL）。
--   • project_id：哪個專案的分潤（薪資明細 label 也帶專案代號＋名稱，
--     這欄是給查詢／對帳用的結構化來源）。
--   • 唯一鍵 (bonus_run_id, employee_id, project_id)：同一批同一人同一
--     案只能寫一列——重按發放、併發發放、失敗重試都不會重複撥入。
--     手動加減項 bonus_run_id 為 NULL，NULL 互不相等，不受影響。
--     沖銷批次是另一批（金額取負），各寫各的，淨額歸零。
--
-- 可重跑。未套用前：獎金批次按發放會回 409 migration_required（不發放、
-- 不凍結），不會出現「已發放但錢沒進薪資」。
BEGIN;

ALTER TABLE public.payroll_adjustments
  ADD COLUMN IF NOT EXISTS bonus_run_id uuid REFERENCES public.bonus_runs(id),
  ADD COLUMN IF NOT EXISTS project_id uuid REFERENCES public.projects(id);

CREATE UNIQUE INDEX IF NOT EXISTS payroll_adjustments_bonus_run_uq
  ON public.payroll_adjustments (bonus_run_id, employee_id, project_id);

CREATE INDEX IF NOT EXISTS payroll_adjustments_bonus_run_idx
  ON public.payroll_adjustments (bonus_run_id)
  WHERE bonus_run_id IS NOT NULL;

COMMENT ON COLUMN public.payroll_adjustments.bonus_run_id IS
  '季獎金批次來源（sql/0208）：發放當下由系統寫入；NULL＝HR 手動加減項。來自獎金批次的列不可在薪資頁改／刪，要更正走沖銷批次。';
COMMENT ON COLUMN public.payroll_adjustments.project_id IS
  '專案分潤來源（sql/0208）：這筆獎金是哪個專案的分潤。';

COMMIT;
