-- 2026-12-24 法規更新：查詢紀錄（本檔 ＝ sql/0180 ＝ migration 0190）。
--
-- 每次實際查詢官方網站（每月自動，或平台管理員按「立即檢查」）留一筆：誰觸發、各結果幾個、每個來源讀到什麼。
-- 沒有到期來源的排程不留紀錄。與其他 law_watch_* 表相同：全平台共用、沒有 tenant_id；按的人只對同租戶顯示姓名。
-- RLS 開啟不給 policy（只走 API 的 service role）。可重跑；還原＝DROP TABLE public.law_watch_runs。
CREATE TABLE IF NOT EXISTS public.law_watch_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  trigger text NOT NULL,
  started_at timestamptz NOT NULL,
  finished_at timestamptz NOT NULL,
  actor_tenant_id uuid REFERENCES public.tenants(id) ON DELETE SET NULL,
  actor_emp_id uuid REFERENCES public.employees(id) ON DELETE SET NULL,
  counts jsonb NOT NULL DEFAULT '{}'::jsonb,
  results jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
DO $$ BEGIN
  ALTER TABLE public.law_watch_runs ADD CONSTRAINT law_watch_runs_trigger_chk CHECK (trigger IN ('cron', 'manual'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
CREATE INDEX IF NOT EXISTS law_watch_runs_started_idx ON public.law_watch_runs (started_at DESC);

ALTER TABLE public.law_watch_runs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.law_watch_runs FROM anon, authenticated;
GRANT ALL ON public.law_watch_runs TO service_role;
NOTIFY pgrst, 'reload schema';
