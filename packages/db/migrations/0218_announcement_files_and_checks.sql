-- 2026-12-27 公告三件（本檔 ＝ sql/0218）：附加檔、員工看簽完的掃描檔、員工打勾。
--
--   announcement_attachments                      公告附加檔（跟著內容版本；移除＝標記 removed_at，檔案不刪）
--   announcement_signature_sheets.employee_visible 這份簽名掃描檔要不要給員工看；既有掃描檔一律 false（不追溯公開）
--   announcement_acknowledgements.checked_at       員工本人按「我已看過」的時間（只記第一次）；
--                                                  與紙本簽署 signed_at、開頁自動記錄 viewed_at 是三件不同的事
-- 附加檔沿用私有 bucket announcement-sheets（路徑前綴 {tenant}/attachments/），不必新建 bucket。
-- 未套用時公告照舊運作：沒有附加檔與打勾，相關寫入回 409 migration_required。可重跑。
-- 只由 API（service role）存取：RLS 開、不給 policy。
BEGIN;

ALTER TABLE public.announcement_signature_sheets
  ADD COLUMN IF NOT EXISTS employee_visible boolean NOT NULL DEFAULT false;
ALTER TABLE public.announcement_acknowledgements
  ADD COLUMN IF NOT EXISTS checked_at timestamptz;

CREATE TABLE IF NOT EXISTS public.announcement_attachments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants(id),
  version_id uuid NOT NULL REFERENCES public.announcement_versions(id),
  file_name text NOT NULL,
  storage_path text NOT NULL,
  size_bytes integer NOT NULL DEFAULT 0,
  content_type text,
  content_hash text,
  uploaded_by_emp_id uuid REFERENCES public.employees(id),
  uploaded_at timestamptz NOT NULL DEFAULT now(),
  removed_at timestamptz,
  removed_by_emp_id uuid REFERENCES public.employees(id)
);
CREATE INDEX IF NOT EXISTS announcement_attachments_version_idx
  ON public.announcement_attachments (tenant_id, version_id);

ALTER TABLE public.announcement_attachments ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.announcement_attachments FROM anon, authenticated;
GRANT ALL ON TABLE public.announcement_attachments TO service_role;
DROP TRIGGER IF EXISTS audit_all ON public.announcement_attachments;
CREATE TRIGGER audit_all AFTER INSERT OR UPDATE OR DELETE ON public.announcement_attachments
  FOR EACH ROW EXECUTE FUNCTION public.audit_row();
DROP TRIGGER IF EXISTS no_hard_delete ON public.announcement_attachments;
CREATE TRIGGER no_hard_delete BEFORE DELETE ON public.announcement_attachments
  FOR EACH ROW EXECUTE FUNCTION public.forbid_hard_delete();

COMMIT;
