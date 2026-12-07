-- 2026-12-07 驗收修正（本檔 ＝ sql/0114 ＝ migration 0124；接 0123 ＝ sql/0113）。
--
-- worklog_interviews 的防重複索引只看「未結案」（pending／scheduled）：面談完成（done）後若員工又繼續缺寫，
-- 系統要能再建一筆，即使日期組合與已完成那筆相同（員工再選一次「至主管辦公室」）。cancelled 原本就不算。
-- 只有 DDL，可重跑。
DROP INDEX IF EXISTS public.worklog_interviews_open_uq;
CREATE UNIQUE INDEX IF NOT EXISTS worklog_interviews_open_uq ON public.worklog_interviews (tenant_id, employee_id, kind, ref_dates)
  WHERE status IN ('pending', 'scheduled');
