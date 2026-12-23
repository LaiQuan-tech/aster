-- 2026-12-24 法規更新監測（本檔 ＝ sql/0160 ＝ migration 0170）。
--
-- API（services/law-watch/）由 Vercel Cron 定期查官方法規頁面，只作提醒，**不改任何費率或計薪**。
-- 政府資料與租戶無關，三張表全平台共用一份（沒有 tenant_id）：
--   • law_watch_sources  每個監測來源一列：上次檢查、連續失敗天數、上次結果快照（id＝程式內的來源代碼）；
--                        status='pending'＝已列入清單、還沒有結果（created_at 用來算等了幾天）。
--   • law_watch_changes  偵測到的變動：同一來源同一內容只有一列（唯一索引＝去重）；處理紀錄留在列上
--                        （resolved 但沒有處理人＝系統自動留的文字修訂紀錄）。
--   • law_watch_locks    租約鎖：避免重複執行（id='run'）與「立即檢查」限流（id='manual'），
--                        另以 id='cron' 的 updated_at 記排程最後執行時間。
-- RLS 開啟不給 policy（只走 API 的 service role）。可重跑；還原＝DROP 這三張表。
CREATE TABLE IF NOT EXISTS public.law_watch_sources (
  id text PRIMARY KEY,
  status text NOT NULL DEFAULT 'pending',
  last_attempt_at timestamptz,
  last_success_at timestamptz,
  amended_on date,
  snapshot jsonb,
  consecutive_failures integer NOT NULL DEFAULT 0,
  last_failed_on date,
  last_error text,
  failure_alerted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
DO $$ BEGIN
  ALTER TABLE public.law_watch_sources ADD CONSTRAINT law_watch_sources_status_chk CHECK (status IN ('pending', 'ok', 'failed'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS public.law_watch_changes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_id text NOT NULL REFERENCES public.law_watch_sources(id),
  fingerprint text NOT NULL,
  amended_on date,
  previous_amended_on date,
  summary text NOT NULL,
  items jsonb NOT NULL DEFAULT '[]'::jsonb,
  official_url text NOT NULL,
  detected_at timestamptz NOT NULL DEFAULT now(),
  notified_at timestamptz,
  status text NOT NULL DEFAULT 'open',
  resolved_at timestamptz,
  resolved_by_tenant_id uuid REFERENCES public.tenants(id),
  resolved_by_emp_id uuid REFERENCES public.employees(id),
  resolve_note text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS law_watch_changes_source_fingerprint_uq ON public.law_watch_changes (source_id, fingerprint);
CREATE INDEX IF NOT EXISTS law_watch_changes_status_idx ON public.law_watch_changes (status, detected_at DESC);
DO $$ BEGIN
  ALTER TABLE public.law_watch_changes ADD CONSTRAINT law_watch_changes_status_chk
    CHECK (status IN ('open', 'resolved') AND (status = 'open' OR resolved_at IS NOT NULL));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS public.law_watch_locks (
  id text PRIMARY KEY,
  holder text NOT NULL,
  locked_until timestamptz NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.law_watch_sources ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.law_watch_changes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.law_watch_locks ENABLE ROW LEVEL SECURITY;

-- 新表不一定會自動授權（Supabase 2026-10-30 起）：明確只開給 API 用的 service_role。
REVOKE ALL ON public.law_watch_sources, public.law_watch_changes, public.law_watch_locks FROM anon, authenticated;
GRANT ALL ON public.law_watch_sources, public.law_watch_changes, public.law_watch_locks TO service_role;
NOTIFY pgrst, 'reload schema';
