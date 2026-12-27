-- 2026-12-27 員工日期防呆（本檔 ＝ sql/0205）：到職日／離職日年份不可早於 1900。
-- 起因：到職日誤填民國年（0115-11-02），年資被算成一千多年、多發 30 日特休。
-- 畫面會自動把民國年換成西元、API 會擋（@hr/rules roc-date），這裡是最後防線。可重跑。
DO $$ BEGIN
  ALTER TABLE public.employees ADD CONSTRAINT employees_dates_ad_chk
    CHECK ((hire_date IS NULL OR hire_date >= DATE '1900-01-01')
       AND (terminated_at IS NULL OR terminated_at >= DATE '1900-01-01'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
