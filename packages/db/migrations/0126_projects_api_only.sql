-- projects 改為只走 API（service role）。
-- 原規則 projects_tenant_read 允許同租戶任何登入者直接用 PostgREST 讀整列，含獎金池、獎金比例、其他支出；
-- API 早已依角色遮罩這些欄位，前端也沒有直連讀取。RLS 維持啟用、不留 SELECT policy＝直連一律讀不到。
-- 還原：重跑 0015_rls_projects.sql 的 projects_tenant_read 段落。
ALTER TABLE public.projects ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS projects_tenant_read ON public.projects;
