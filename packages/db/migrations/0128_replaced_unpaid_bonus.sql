-- 2026-12-24 舊階段「被取代前沒發的獎金」由老闆決定納入或不納入（本檔 ＝ sql/0118；接 0127 ＝ sql/0117）。
--
-- 專案被新階段取代並封存時，取代前就登錄、卻沒有任何已發放批次算過的獎金，系統無法判斷是刻意不發還是漏發，
-- 列在季獎金批次的待確認清單，由老闆決定。這裡記下決定、決定當時的金額、時間與決定人：
--   replaced_unpaid_decision  include＝納入季獎金／exclude＝不發；NULL＝待確認。
--   replaced_unpaid_amount    決定當時的未發合計；之後未發金額變大，決定就失效、要重新確認。
-- 完整經過另寫 audit_logs。純 DDL、可重跑，不動任何既有資料列；未套用前清單照列，只是還不能按決定。

ALTER TABLE public.projects ADD COLUMN IF NOT EXISTS replaced_unpaid_decision text;
ALTER TABLE public.projects ADD COLUMN IF NOT EXISTS replaced_unpaid_amount numeric(14, 2);
ALTER TABLE public.projects ADD COLUMN IF NOT EXISTS replaced_unpaid_decided_at timestamptz;
ALTER TABLE public.projects ADD COLUMN IF NOT EXISTS replaced_unpaid_decided_by_emp_id uuid;
DO $$ BEGIN
  ALTER TABLE public.projects ADD CONSTRAINT projects_replaced_unpaid_decision_chk
    CHECK (replaced_unpaid_decision IS NULL
           OR (replaced_unpaid_decision IN ('include', 'exclude') AND replaced_unpaid_amount IS NOT NULL AND replaced_unpaid_amount >= 0));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

NOTIFY pgrst, 'reload schema';
