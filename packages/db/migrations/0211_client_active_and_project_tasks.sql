-- 2026-12-27：客戶停用（有往來紀錄擋刪除，改停用）＋專案任務/範本/客戶進度連結。
-- 可重跑。API 在未套用時降級：客戶停用回 migration_required、專案任務回空清單＋提示，不崩。
ALTER TABLE public.clients ADD COLUMN IF NOT EXISTS is_active boolean NOT NULL DEFAULT true;

CREATE TABLE IF NOT EXISTS public.project_tasks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants(id),
  project_id uuid NOT NULL REFERENCES public.projects(id),
  parent_id uuid REFERENCES public.project_tasks(id),
  title text NOT NULL,
  description text,
  assignee_emp_id uuid REFERENCES public.employees(id),
  due_on date,
  status text NOT NULL DEFAULT 'todo' CHECK (status IN ('todo','doing','waiting_client','done','cancelled')),
  is_milestone boolean NOT NULL DEFAULT false,
  client_visible boolean NOT NULL DEFAULT false,
  client_confirmed_at timestamptz,
  client_confirmed_name text,
  waiting_since timestamptz,
  completed_at timestamptz,
  sort_order integer NOT NULL DEFAULT 0,
  created_by_emp_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
CREATE INDEX IF NOT EXISTS project_tasks_project_idx ON public.project_tasks (tenant_id, project_id, sort_order);
CREATE INDEX IF NOT EXISTS project_tasks_assignee_idx ON public.project_tasks (tenant_id, assignee_emp_id, due_on);

CREATE TABLE IF NOT EXISTS public.project_task_comments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants(id),
  project_id uuid NOT NULL REFERENCES public.projects(id),
  task_id uuid REFERENCES public.project_tasks(id),
  author_emp_id uuid REFERENCES public.employees(id),
  body text NOT NULL,
  attachment_name text,
  attachment_path text,
  client_visible boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
CREATE INDEX IF NOT EXISTS project_task_comments_project_idx ON public.project_task_comments (tenant_id, project_id, created_at);

CREATE TABLE IF NOT EXISTS public.project_templates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants(id),
  name text NOT NULL,
  items jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_by_emp_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);

CREATE TABLE IF NOT EXISTS public.project_client_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants(id),
  project_id uuid NOT NULL REFERENCES public.projects(id),
  token_hash text NOT NULL UNIQUE,
  expires_at timestamptz,
  revoked_at timestamptz,
  created_by_emp_id uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS project_client_links_project_idx ON public.project_client_links (tenant_id, project_id);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['project_tasks','project_task_comments','project_templates','project_client_links']
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP TRIGGER IF EXISTS audit_all ON public.%I', t);
    EXECUTE format('CREATE TRIGGER audit_all AFTER INSERT OR DELETE OR UPDATE ON public.%I FOR EACH ROW EXECUTE FUNCTION audit_row()', t);
  END LOOP;
END $$;
