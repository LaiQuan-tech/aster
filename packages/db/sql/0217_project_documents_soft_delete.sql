-- 2026-12-27 專案文件／合約掃描檔軟刪除（本檔 ＝ sql/0217）。
--
-- 會議 0914：合約檔案刪了要救得回來。刪除改成只標記 deleted_at，Storage 的實體檔不動；
-- retain_until ＝ 最少保留到哪一天（API 寫入；目前沒有任何自動清除作業，過了保留日也不會被刪）。
-- 未套用時：API 的刪除回 409 migration_required（不會退回真刪），其他功能照舊。可重跑。
BEGIN;

ALTER TABLE public.project_documents ADD COLUMN IF NOT EXISTS deleted_at timestamptz;
ALTER TABLE public.project_documents ADD COLUMN IF NOT EXISTS deleted_by_emp_id uuid;
ALTER TABLE public.project_documents ADD COLUMN IF NOT EXISTS retain_until date;
CREATE INDEX IF NOT EXISTS project_documents_deleted_idx
  ON public.project_documents (tenant_id, project_id) WHERE deleted_at IS NOT NULL;

COMMENT ON COLUMN public.project_documents.deleted_at IS '軟刪除時間；NULL＝有效。實體檔仍在 Storage，可還原。';
COMMENT ON COLUMN public.project_documents.retain_until IS '刪除後最少保留到的日期；到期也不會自動清除。';

-- 刪除專案的擋刪條件「專案文件」只算還沒刪除的（與 API services/project-delete.ts 一致）；
-- 不改的話，刪掉的文件會讓專案永遠刪不掉。只替換那一行條件，函式其餘內容原樣保留；已改過就不會再命中。
DO $$
DECLARE
  r record;
  v_old text := 'FROM public.project_documents d WHERE d.tenant_id = p_tenant_id AND d.project_id = p_project_id;';
  v_new text := 'FROM public.project_documents d WHERE d.tenant_id = p_tenant_id AND d.project_id = p_project_id AND d.deleted_at IS NULL;';
BEGIN
  FOR r IN
    SELECT p.oid FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public' AND p.proname = 'soft_delete_project' AND position(v_old IN p.prosrc) > 0
  LOOP
    EXECUTE replace(pg_get_functiondef(r.oid), v_old, v_new);
  END LOOP;
END $$;

COMMIT;
