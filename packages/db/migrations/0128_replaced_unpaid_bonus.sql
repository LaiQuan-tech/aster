-- 2026-12-24 舊階段「被取代前沒發的獎金」由老闆決定納入或不納入（本檔 ＝ sql/0118；接 0127 ＝ sql/0117）。
--
-- 專案被新階段取代並封存時，取代前就登錄、卻沒有任何已發放批次算過的獎金，系統無法判斷是刻意不發還是漏發，
-- 列在季獎金批次的待確認清單，由老闆決定。這裡記下決定、決定當時的金額、時間與決定人：
--   replaced_unpaid_decision  include＝納入季獎金／exclude＝不發；NULL＝待確認。
--   replaced_unpaid_amount    決定當時的未發合計（顯示與追查用）。
--   replaced_unpaid_snapshot  決定當時每人金額與已算過這筆的批次；之後有人金額變多、或發出後被沖銷，就回到待確認。
--
-- project_subcontracts.copied_from_subcontract_id：複製新階段時記住下包來自舊階段哪一列，
-- 新階段改了項目、廠商或科別後，年度總表仍認得是同一筆、只計一次。NULL＝不是複製來的（或舊資料，退回比對文字）。
--
-- 完整經過另寫 audit_logs。純 DDL、可重跑，不動任何既有資料列；未套用前清單照列，只是還不能按決定。

ALTER TABLE public.projects ADD COLUMN IF NOT EXISTS replaced_unpaid_decision text;
ALTER TABLE public.projects ADD COLUMN IF NOT EXISTS replaced_unpaid_amount numeric(14, 2);
ALTER TABLE public.projects ADD COLUMN IF NOT EXISTS replaced_unpaid_snapshot jsonb;
ALTER TABLE public.projects ADD COLUMN IF NOT EXISTS replaced_unpaid_decided_at timestamptz;
ALTER TABLE public.projects ADD COLUMN IF NOT EXISTS replaced_unpaid_decided_by_emp_id uuid;
DO $$ BEGIN
  ALTER TABLE public.projects ADD CONSTRAINT projects_replaced_unpaid_decision_chk
    CHECK (replaced_unpaid_decision IS NULL
           OR (replaced_unpaid_decision IN ('include', 'exclude') AND replaced_unpaid_amount IS NOT NULL AND replaced_unpaid_amount >= 0));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

ALTER TABLE public.project_subcontracts ADD COLUMN IF NOT EXISTS copied_from_subcontract_id uuid;

NOTIFY pgrst, 'reload schema';
