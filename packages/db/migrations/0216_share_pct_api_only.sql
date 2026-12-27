-- 2026-12-27 I-1 獎金趴數收權限：project_members／project_share_adjustments 改為只走 API（service role）。
-- 原規則 project_members_scoped_read、project_share_adj_scoped_read（sql/0015）允許本人、HR、專案負責人、部門主管
-- 用自己的登入憑證直接從 PostgREST 讀 share_pct 與歷次趴數；趴數現在只有老闆與算獎金的人可看，API 已遮罩，
-- 前端也沒有直連讀取這兩張表。RLS 維持啟用、不留 SELECT policy＝直連一律讀不到。
-- is_project_lead()／is_project_member() 是 SECURITY DEFINER，不受影響。可重跑；未套用時 API 行為不變。
-- 還原：重跑 packages/db/sql/0015_rls_projects.sql 的這兩個 policy 段落。
ALTER TABLE public.project_members ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS project_members_scoped_read ON public.project_members;
ALTER TABLE public.project_share_adjustments ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS project_share_adj_scoped_read ON public.project_share_adjustments;
