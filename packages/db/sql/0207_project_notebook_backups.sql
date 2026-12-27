-- 2026-12-27 專案明細表＝專案筆記本＋每月備份（本檔 ＝ sql/0207；
-- 接 sql/0206 值日換班，sql/0204/0205 為平行作業）。
--
-- 業主：「專案明細表是每一個專案的筆記本的概念。所有的合約、數字以及
-- 撥款的數字以及分潤的過程都會記錄在這邊，那這個會需要每個月備份。
-- 備份的紀錄也要有，那要可以隨時調出之前的備份。」
--
-- 合約／請款收款／撥款／分潤歷程都已有各自的表，筆記本頁只是集中呈現，
-- 本檔只補兩張缺的表：
--
--   project_notes           筆記本的「備註記事」：一列一則，誰寫的、何時寫的。
--                           軟刪除（deleted_at），不硬刪——記事也是歷程的一部分。
--   project_backup_records  專案明細每月備份的紀錄：一列一次備份（自動／手動、
--                           誰觸發、範圍、筆數、大小、檔案清單含 sha256）。
--                           檔案本體在 Storage tenant-snapshots bucket 的
--                           {tenantId}/project-backups/{period}/{recordId}/ 底下
--                           （Excel 總表＋JSON 快照＋manifest.json），與既有
--                           月度全表快照共用同一個私有 bucket。
--                           **沒有刪除端點**：一般使用者（含 HR）不能刪備份；
--                           DB 層再掛 no_hard_delete 擋硬刪，清理由維護人員
--                           依保留政策手動處理（同既有快照）。
--
-- 可重跑：CREATE TABLE／INDEX IF NOT EXISTS、trigger DROP 後重建。
-- RLS ENABLE 不給 policy（比照 sql/0040 [A]：前端不直接讀，讀寫皆走 API
-- service_role）。掛 audit_all＋no_hard_delete（project_notes 另掛
-- set_updated_at）。
-- 未套用時 API 降級：筆記本時間軸照常顯示、記事區提示待套用本檔；
-- 專案備份清單回 available:false 提示待套用，手動備份回
-- project_backup_not_ready，每月排程略過並記 log，不崩。
BEGIN;

CREATE TABLE IF NOT EXISTS public.project_notes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants(id),
  project_id uuid NOT NULL REFERENCES public.projects(id),
  body text NOT NULL CHECK (char_length(btrim(body)) > 0),
  created_by_emp_id uuid REFERENCES public.employees(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  deleted_by_emp_id uuid REFERENCES public.employees(id)
);

CREATE INDEX IF NOT EXISTS project_notes_project_idx
  ON public.project_notes (tenant_id, project_id, created_at DESC)
  WHERE deleted_at IS NULL;

ALTER TABLE public.project_notes ENABLE ROW LEVEL SECURITY;

DROP TRIGGER IF EXISTS no_hard_delete ON public.project_notes;
CREATE TRIGGER no_hard_delete
  BEFORE DELETE ON public.project_notes
  FOR EACH ROW EXECUTE FUNCTION public.forbid_hard_delete();
DROP TRIGGER IF EXISTS audit_all ON public.project_notes;
CREATE TRIGGER audit_all
  AFTER INSERT OR UPDATE OR DELETE ON public.project_notes
  FOR EACH ROW EXECUTE FUNCTION public.audit_row();
DROP TRIGGER IF EXISTS set_updated_at ON public.project_notes;
CREATE TRIGGER set_updated_at
  BEFORE UPDATE ON public.project_notes
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

COMMENT ON TABLE public.project_notes IS
  '專案筆記本備註記事（sql/0207）：一列一則，軟刪除；合約／數字／撥款／分潤歷程在各自的表，筆記本頁集中呈現。';

CREATE TABLE IF NOT EXISTS public.project_backup_records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants(id),
  -- 備份所屬月份 'YYYY-MM'（自動備份＝執行當月，內容為當下全專案明細快照）。
  period text NOT NULL CHECK (period ~ '^\d{4}-(0[1-9]|1[0-2])$'),
  trigger text NOT NULL CHECK (trigger IN ('auto', 'manual')),
  -- 手動觸發者；自動排程為 NULL。
  created_by_emp_id uuid REFERENCES public.employees(id),
  status text NOT NULL DEFAULT 'running'
    CHECK (status IN ('running', 'complete', 'failed')),
  -- 範圍說明（例：全專案明細（含封存）· 年度總表 Excel 2025/2026 ＋ JSON 快照）。
  scope text NOT NULL DEFAULT '',
  project_count integer NOT NULL DEFAULT 0,
  total_rows integer NOT NULL DEFAULT 0,
  total_bytes bigint NOT NULL DEFAULT 0,
  -- 各表筆數 { "projects": 123, "contracts": 45, ... }
  row_counts jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- 檔案清單 [{ "name", "path", "kind": "xlsx|json|manifest", "bytes", "sha256" }]
  files jsonb NOT NULL DEFAULT '[]'::jsonb,
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);

CREATE INDEX IF NOT EXISTS project_backup_records_tenant_idx
  ON public.project_backup_records (tenant_id, created_at DESC);
-- 每月自動備份冪等判讀：同租戶同月份已有 complete 的 auto 紀錄就不再重跑。
CREATE INDEX IF NOT EXISTS project_backup_records_auto_idx
  ON public.project_backup_records (tenant_id, period, trigger, status);

ALTER TABLE public.project_backup_records ENABLE ROW LEVEL SECURITY;

DROP TRIGGER IF EXISTS no_hard_delete ON public.project_backup_records;
CREATE TRIGGER no_hard_delete
  BEFORE DELETE ON public.project_backup_records
  FOR EACH ROW EXECUTE FUNCTION public.forbid_hard_delete();
DROP TRIGGER IF EXISTS audit_all ON public.project_backup_records;
CREATE TRIGGER audit_all
  AFTER INSERT OR UPDATE OR DELETE ON public.project_backup_records
  FOR EACH ROW EXECUTE FUNCTION public.audit_row();

COMMENT ON TABLE public.project_backup_records IS
  '專案明細每月備份紀錄（sql/0207）：自動／手動、觸發者、範圍、筆數、大小、檔案清單；檔案在 tenant-snapshots/{tenantId}/project-backups/。無刪除端點，一般使用者不可刪。';

COMMIT;
