-- 2026-12-27 專案 Trello 式看板＋自訂狀態欄位（本檔 ＝ sql/0202；接 sql/0201）。
--
-- 業主：「要有類似 Trello 的專案管理功能，專案狀態要可以自訂」。
--
-- ── 為什麼不直接把 projects.status 改成自訂 ──────────────────────────
-- projects.status 是**案情**，寫死四值（active 進行中／suspended 暫停／
-- closed 結案／terminated 已解約，見 schema/projects.ts 與
-- api services/project-status.ts）。財務邏輯依賴它判斷終止與否：
--   • 獎金表「已結案」分組（bonus-sheet：isTerminal 或已封存）
--   • 自動封存（project-archive：只封存 closed／terminated，暫停永不）
--   • 換案取代鎖定／複製（project-delete／project-duplicate）
-- 一旦 status 本人可自訂，「哪些算終止」就寫不死。所以自訂的是**看板欄位**，
-- 系統狀態原封不動，兩者用 system_key 對應：
--
--   project_statuses（每租戶一組欄位）：name 自訂、sort_order 排序、
--     color 選填（#rrggbb）、system_key 可空（active／suspended／closed／
--     terminated 之一，同一 system_key 可有多欄，如「設計中」「送審中」都對應 active）。
--   projects.board_status_id：卡片現在在哪一欄；NULL＝未分類
--     （API 顯示時退回 system_key＝projects.status 的第一欄，沒有才進未分類）。
--
-- 拖曳規則（API routes/project-board.ts）：
--   • 拖到有 system_key 的欄 → 同步 projects.status（走既有 resolveStatusPatch，
--     改案情必填理由、轉回 active 自動解除封存，規則不變）。
--   • 拖到 system_key 為 NULL 的自訂欄 → 只動 board_status_id，案情不變，
--     財務判斷完全不受影響。
--   • 刪欄位：卡片移到指定欄或未分類（board_status_id=NULL），不動案情。
--
-- 種子：每個「還沒有任何欄位」的租戶種四欄（進行中／暫停／結案／已解約，
-- system_key 一一對應），並回填既有專案 board_status_id（依現有 status）。
-- 新租戶（本檔套用後才建立）由 API 第一次讀看板時 lazy 種子同一組。
-- 可重跑：建表／加欄 IF NOT EXISTS；種子只碰零欄位的租戶（不會把使用者
-- 刪掉的欄位種回來）；回填只碰 board_status_id 仍為 NULL 者。
--
-- 未套用時 API 降級：看板照常顯示（四個系統欄位虛擬呈現、卡片依 status 分欄），
-- 欄位 CRUD／拖曳回 409 migration_required（比照 sql/0200／0201 慣例）。
-- 只由 API（service role）存取：RLS 開、不給 policy。
BEGIN;

CREATE TABLE IF NOT EXISTS public.project_statuses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants(id),
  name text NOT NULL,
  sort_order integer NOT NULL DEFAULT 0,
  color text,
  system_key text,
  created_by_emp_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
DO $$ BEGIN
  ALTER TABLE public.project_statuses ADD CONSTRAINT project_statuses_name_chk
    CHECK (char_length(btrim(name)) BETWEEN 1 AND 40);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE public.project_statuses ADD CONSTRAINT project_statuses_color_chk
    CHECK (color IS NULL OR color ~ '^#[0-9a-fA-F]{6}$');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE public.project_statuses ADD CONSTRAINT project_statuses_system_key_chk
    CHECK (system_key IS NULL OR system_key IN ('active', 'suspended', 'closed', 'terminated'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE public.project_statuses ADD CONSTRAINT project_statuses_sort_order_chk
    CHECK (sort_order BETWEEN 0 AND 100000);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
-- 同租戶欄位名稱不可重複（大小寫不敏感）；API 先擋、這裡是最後防線。
CREATE UNIQUE INDEX IF NOT EXISTS project_statuses_tenant_name_uq
  ON public.project_statuses (tenant_id, lower(btrim(name)));
CREATE INDEX IF NOT EXISTS project_statuses_tenant_sort_idx
  ON public.project_statuses (tenant_id, sort_order, created_at);

ALTER TABLE public.project_statuses ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
  REVOKE ALL ON TABLE public.project_statuses FROM anon, authenticated;
EXCEPTION WHEN undefined_object THEN NULL; END $$;
DO $$ BEGIN
  GRANT ALL ON TABLE public.project_statuses TO service_role;
EXCEPTION WHEN undefined_object THEN NULL; END $$;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public' AND p.proname = 'audit_row') THEN
    EXECUTE 'DROP TRIGGER IF EXISTS audit_all ON public.project_statuses';
    EXECUTE 'CREATE TRIGGER audit_all AFTER INSERT OR UPDATE OR DELETE ON public.project_statuses FOR EACH ROW EXECUTE FUNCTION public.audit_row()';
  END IF;
END $$;

-- 卡片所在欄位。刪欄位時 API 先把卡片移走，這裡 ON DELETE SET NULL 是保險
-- （直接刪列也不會弄丟專案，只會變未分類）。跨租戶一致性由 API 檢查
-- （欄位與專案同 tenant_id 才可指派），比照 parent_project_id 軟參照慣例。
ALTER TABLE public.projects
  ADD COLUMN IF NOT EXISTS board_status_id uuid
  REFERENCES public.project_statuses(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS projects_tenant_board_status_idx
  ON public.projects (tenant_id, board_status_id);

-- 種子：只給還沒有任何欄位的租戶（重跑不會種回使用者刪掉的欄）。
INSERT INTO public.project_statuses (tenant_id, name, sort_order, color, system_key)
SELECT t.id, d.name, d.sort_order, d.color, d.system_key
FROM public.tenants t
CROSS JOIN (VALUES
  ('進行中', 0,  '#2563eb', 'active'),
  ('暫停',   10, '#d97706', 'suspended'),
  ('結案',   20, '#16a34a', 'closed'),
  ('已解約', 30, '#dc2626', 'terminated')
) AS d(name, sort_order, color, system_key)
WHERE NOT EXISTS (
  SELECT 1 FROM public.project_statuses ps WHERE ps.tenant_id = t.id
);

-- 回填：既有專案依現有案情進對應欄（只碰尚未指派者；已刪除的不回填）。
UPDATE public.projects p
SET board_status_id = ps.id
FROM public.project_statuses ps
WHERE ps.tenant_id = p.tenant_id
  AND ps.system_key = p.status
  AND p.board_status_id IS NULL
  AND p.deleted_at IS NULL
  -- 同一 system_key 若已有自訂多欄，取排序最前那欄（與 API 未分類退回規則一致）。
  AND ps.id = (
    SELECT ps2.id FROM public.project_statuses ps2
    WHERE ps2.tenant_id = p.tenant_id AND ps2.system_key = p.status
    ORDER BY ps2.sort_order, ps2.created_at, ps2.id
    LIMIT 1
  );

COMMIT;
