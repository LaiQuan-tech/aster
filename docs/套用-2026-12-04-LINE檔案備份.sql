-- 2026-12-04 LINE 官方帳號收檔 → NAS 備份（本檔 ＝ sql/0113 ＝ migration 0123；接 0122 ＝ sql/0112）。
--
-- 業主決定（2026-12-04）：
--   1. 有人在 LINE 官方帳號（一對一私訊，或把官方帳號拉進群組）傳檔案／圖片／影片／語音，就備份到公司 NAS。
--   2. NAS 不對外開放 → 雲端只當中繼站：webhook（POST /line/files/webhook）收到就從 LINE 下載、存進私有 bucket
--      line-file-backups；NAS 上的同步程式（tools/line-nas-sync）定時往外拉、存成中文資料夾／檔名、回報已收到。
--   3. Supabase Storage 的物件鍵只收 ASCII，所以雲端檔名用代碼（{tenant}/{YYYY-MM}/{message_id}.{ext}），
--      中文檔名、傳送人、群組名與 NAS 上的相對路徑（nas_path）記在本表。
--   4. NAS 回報收到（synced_at）之後，雲端那份過保留天數（env LINE_FILES_RETENTION_DAYS，預設 7）就刪掉
--      （purged_at），列本身留著當收檔紀錄。
--
-- 狀態 status：
--   pending   webhook 已登記、還沒下載成功（下載中，或上一次失敗等重試；last_error 記原因）
--   stored    檔案已在雲端 bucket，等 NAS 來拉
--   skipped   不備份（超過大小上限、LINE 已不提供內容）；last_error 記原因，NAS 不會拉
--   NAS 收到與雲端刪除另記 synced_at／purged_at，不併進 status（stored + synced_at 有值 ＝ 已進 NAS）。
--
-- 不掛 audit_all：不經手金額、不是人事資料，且每天筆數可能很多；收檔紀錄本身就是本表。
-- 權限：RLS 開、不給 policy、revoke anon／authenticated，只有 API（service_role）讀寫。
-- 前提：已套 0122（sql/0112）。只加表／加 bucket，不動任何既有資料列；可重跑。

CREATE TABLE IF NOT EXISTS public.line_file_backups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants(id),
  -- LINE 的識別：message_id 一則訊息一個，webhook 重送（redelivery）時相同 → 唯一鍵擋重複。
  message_id text NOT NULL,
  webhook_event_id text,
  message_type text NOT NULL,
  -- 來源：user＝一對一私訊、group＝群組、room＝多人聊天室。source_id 是群組／聊天室 id，私訊則同 sender_user_id。
  source_type text NOT NULL,
  source_id text NOT NULL,
  source_name text,
  sender_user_id text,
  sender_name text,
  -- LINE 送來的原始檔名（只有 file 類型有；圖片／影片／語音由 API 依時間產生）。
  original_file_name text,
  content_type text,
  size_bytes bigint,
  sha256 text,
  sent_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'pending',
  attempts integer NOT NULL DEFAULT 0,
  last_error text,
  storage_path text,
  -- NAS 上的相對路徑（同步程式照這個存）；存進雲端時算好、之後不再變，重拉也落在同一處。
  nas_path text,
  synced_at timestamptz,
  purged_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS line_file_backups_tenant_message_uq ON public.line_file_backups (tenant_id, message_id);
-- NAS 拉檔：stored 且還沒收到的，舊到新。
CREATE INDEX IF NOT EXISTS line_file_backups_unsynced_idx
  ON public.line_file_backups (tenant_id, created_at) WHERE status = 'stored' AND synced_at IS NULL;
-- 重試下載：pending 的，舊到新。
CREATE INDEX IF NOT EXISTS line_file_backups_pending_idx
  ON public.line_file_backups (tenant_id, created_at) WHERE status = 'pending';
-- 清雲端：已收到、還沒刪的。
CREATE INDEX IF NOT EXISTS line_file_backups_purge_idx
  ON public.line_file_backups (tenant_id, synced_at) WHERE synced_at IS NOT NULL AND purged_at IS NULL;

DO $$ BEGIN
  ALTER TABLE public.line_file_backups ADD CONSTRAINT line_file_backups_status_chk
    CHECK (status IN ('pending', 'stored', 'skipped'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE public.line_file_backups ADD CONSTRAINT line_file_backups_message_type_chk
    CHECK (message_type IN ('file', 'image', 'video', 'audio'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE public.line_file_backups ADD CONSTRAINT line_file_backups_source_type_chk
    CHECK (source_type IN ('user', 'group', 'room'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
-- 存進雲端（stored）就一定有雲端路徑與 NAS 路徑；NAS 收到之前不能刪雲端那份。
DO $$ BEGIN
  ALTER TABLE public.line_file_backups ADD CONSTRAINT line_file_backups_stored_paths_chk
    CHECK (status <> 'stored' OR (storage_path IS NOT NULL AND nas_path IS NOT NULL));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE public.line_file_backups ADD CONSTRAINT line_file_backups_purge_after_sync_chk
    CHECK (purged_at IS NULL OR synced_at IS NOT NULL);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

ALTER TABLE public.line_file_backups ENABLE ROW LEVEL SECURITY;
DROP TRIGGER IF EXISTS audit_all ON public.line_file_backups;
DO $$ BEGIN
  REVOKE ALL ON TABLE public.line_file_backups FROM anon, authenticated;
EXCEPTION WHEN undefined_object THEN NULL; END $$;
DO $$ BEGIN
  GRANT ALL ON TABLE public.line_file_backups TO service_role;
EXCEPTION WHEN undefined_object THEN NULL; END $$;

-- ── 私有 bucket ────────────────────────────────────────────────────────
-- private：LINE 傳來的可能是合約、報價單、身分證件照；只給 API（service_role）上傳，NAS 讀取一律走短效 signed URL。
-- storage.objects 預設 RLS 開且沒有 policy ＝ 一律拒絕；不要為了方便加 anon 可讀的 policy。
DO $$ BEGIN
  INSERT INTO storage.buckets (id, name, public)
  VALUES ('line-file-backups', 'line-file-backups', false)
  ON CONFLICT (id) DO NOTHING;
  UPDATE storage.buckets SET public = false WHERE id = 'line-file-backups' AND public IS DISTINCT FROM false;
EXCEPTION WHEN undefined_table THEN NULL; END $$;

-- ── 還原（會連收檔紀錄一起丟；雲端檔案要先在 Supabase 後台清空 bucket）──────────
-- DROP TABLE IF EXISTS public.line_file_backups;
-- delete from storage.buckets where id = 'line-file-backups';
