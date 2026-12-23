-- 2026-12-24 打卡宣導彈窗、未打卡提醒去重、LINE 自助綁定碼（本檔 ＝ sql/0130 ＝ migration 0130，兩處內容相同）。
--
--   • punch_notice_acks   打卡後宣導彈窗的告知紀錄：誰、何時、哪一版（內容雜湊）＋當時的標題與內文；
--                         dismissed_at 有值＝該版按過「不再提示」。內容改版＝新雜湊，會再提示。
--   • punch_reminder_log  未打卡提醒去重：同一人同一天同一個時段（in1／in2…／out1）只發一次。
--   • line_bind_codes     LINE 綁定碼（只存 HMAC，不存明碼）：短效、用一次就失效。
-- 沒套用時：彈窗不出現、提醒整批略過、LINE 綁定顯示未開放；打卡不受影響。
-- 慣例：tenant_id NOT NULL、RLS 開啟不給 policy（只走 API 的 service role）、audit_all trigger、可重跑。只有 DDL，不寫資料。

-- ── punch_notice_acks ─────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.punch_notice_acks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants(id),
  employee_id uuid NOT NULL REFERENCES public.employees(id),
  version text NOT NULL,
  title text NOT NULL,
  body text NOT NULL,
  acknowledged_at timestamptz NOT NULL DEFAULT now(),
  dismissed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS punch_notice_acks_emp_version_uq
  ON public.punch_notice_acks (tenant_id, employee_id, version);

ALTER TABLE public.punch_notice_acks ENABLE ROW LEVEL SECURITY;
DROP TRIGGER IF EXISTS audit_all ON public.punch_notice_acks;
CREATE TRIGGER audit_all AFTER INSERT OR DELETE OR UPDATE ON public.punch_notice_acks
  FOR EACH ROW EXECUTE FUNCTION audit_row();

-- ── punch_reminder_log ────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.punch_reminder_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants(id),
  employee_id uuid NOT NULL REFERENCES public.employees(id),
  work_date date NOT NULL,
  slot text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS punch_reminder_log_emp_date_slot_uq
  ON public.punch_reminder_log (tenant_id, employee_id, work_date, slot);

ALTER TABLE public.punch_reminder_log ENABLE ROW LEVEL SECURITY;
DROP TRIGGER IF EXISTS audit_all ON public.punch_reminder_log;
CREATE TRIGGER audit_all AFTER INSERT OR DELETE OR UPDATE ON public.punch_reminder_log
  FOR EACH ROW EXECUTE FUNCTION audit_row();

-- ── line_bind_codes ───────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.line_bind_codes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants(id),
  employee_id uuid NOT NULL REFERENCES public.employees(id),
  code_hash text NOT NULL,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS line_bind_codes_hash_uq ON public.line_bind_codes (code_hash);
CREATE INDEX IF NOT EXISTS line_bind_codes_emp_idx ON public.line_bind_codes (tenant_id, employee_id, created_at);

ALTER TABLE public.line_bind_codes ENABLE ROW LEVEL SECURITY;
DROP TRIGGER IF EXISTS audit_all ON public.line_bind_codes;
CREATE TRIGGER audit_all AFTER INSERT OR DELETE OR UPDATE ON public.line_bind_codes
  FOR EACH ROW EXECUTE FUNCTION audit_row();

-- ── 權限：只給 service_role（同 0113_line_file_backups）────────────────
DO $$ BEGIN
  REVOKE ALL ON public.punch_notice_acks, public.punch_reminder_log, public.line_bind_codes FROM anon, authenticated;
EXCEPTION WHEN undefined_object THEN NULL; END $$;
DO $$ BEGIN
  GRANT ALL ON public.punch_notice_acks, public.punch_reminder_log, public.line_bind_codes TO service_role;
EXCEPTION WHEN undefined_object THEN NULL; END $$;
