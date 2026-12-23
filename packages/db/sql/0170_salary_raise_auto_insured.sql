-- 2026-12-24 調薪完成可維持「投保薪資由系統自動對級距」（本檔 ＝ migrations/0180；接 sql/0106）。
--
--   complete_salary_raise 的 p_labor／p_health 可以是 NULL（＝自動）。以前 NULL 一律 insured_required，
--   原本自動的人調薪完成後只能變成固定申報值。
--   其餘檢查、寫入、簽名、回傳型別、權限都與 0116（sql/0106）相同；只換函式內容，不動任何資料列。
-- SECURITY DEFINER、search_path 固定、只給 service_role。可重跑。
CREATE OR REPLACE FUNCTION public.complete_salary_raise(
  p_tenant_id uuid,
  p_employee_id uuid,
  p_raise_id uuid,
  p_actor_emp_id uuid,
  p_completed_period text,
  p_labor integer,
  p_health integer,
  p_pension integer,
  p_divisor numeric,
  p_reason text,
  p_note text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  r public.salary_raises%ROWTYPE;
  s public.salary_structures%ROWTYPE;
  v_now timestamptz := now();
  v_current text;
  v_prev_pension integer;
  v_next_pension integer;
  v_hourly numeric;
  v_hourly_kept boolean := false;
  v_adj_id uuid;
  v_ins_id uuid;
BEGIN
  IF p_completed_period IS NULL OR p_completed_period !~ '^\d{4}-(0[1-9]|1[0-2])$' THEN
    RAISE EXCEPTION 'invalid_completed_period' USING ERRCODE = '22023';
  END IF;
  -- NULL ＝ 系統自動對級距（2026-12-24）；0 ＝ 不在本公司投保；負數不收。
  IF p_labor < 0 OR p_health < 0 THEN
    RAISE EXCEPTION 'insured_required' USING ERRCODE = '22023';
  END IF;
  IF p_actor_emp_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.employees WHERE id = p_actor_emp_id AND tenant_id = p_tenant_id
  ) THEN
    RAISE EXCEPTION 'actor_not_in_tenant' USING ERRCODE = '42501';
  END IF;
  SELECT to_char(v_now AT TIME ZONE coalesce(nullif(t.timezone, ''), 'Asia/Taipei'), 'YYYY-MM') INTO v_current
    FROM public.tenants t WHERE t.id = p_tenant_id;
  IF v_current IS NULL THEN
    v_current := to_char(v_now AT TIME ZONE 'Asia/Taipei', 'YYYY-MM');
  END IF;

  SELECT * INTO r FROM public.salary_raises
   WHERE id = p_raise_id AND tenant_id = p_tenant_id AND employee_id = p_employee_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'salary_raise_not_found' USING ERRCODE = 'P0002';
  END IF;
  IF r.status <> 'pending' THEN
    RAISE EXCEPTION 'salary_raise_not_pending' USING ERRCODE = '55000';
  END IF;
  IF v_current < r.start_period THEN
    RAISE EXCEPTION 'raise_not_effective_yet' USING ERRCODE = '55000';
  END IF;
  IF p_completed_period < r.start_period OR p_completed_period > v_current THEN
    RAISE EXCEPTION 'invalid_completed_period' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO s FROM public.salary_structures
   WHERE tenant_id = p_tenant_id AND employee_id = p_employee_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'salary_structure_missing' USING ERRCODE = 'P0002';
  END IF;

  v_prev_pension := s.pension_wage;
  v_next_pension := coalesce(p_pension, s.pension_wage);
  -- 時薪（鎖內）：月薪制明示時薪是舊本薪的換算值 → 新本薪 ÷ 除數；議定時薪不動；沒明示 → 不動。
  v_hourly := s.hourly_wage;
  IF coalesce(s.method, 'monthly') = 'monthly' AND s.hourly_wage IS NOT NULL AND s.hourly_wage > 0 THEN
    IF public.salary_hourly_is_derived(s.hourly_wage, s.base_salary, coalesce(nullif(p_divisor, 0), 240)) THEN
      v_hourly := round(r.new_base_salary / coalesce(nullif(p_divisor, 0), 240), 4);
    ELSE
      v_hourly_kept := true;
    END IF;
  END IF;

  UPDATE public.salary_structures
     SET base_salary = r.new_base_salary,
         labor_insured_salary = p_labor,
         health_insured_salary = p_health,
         pension_wage = v_next_pension,
         hourly_wage = v_hourly
   WHERE id = s.id;

  IF s.base_salary IS DISTINCT FROM r.new_base_salary THEN
    INSERT INTO public.salary_adjustments (tenant_id, employee_id, effective_date, new_salary, prev_salary, reason, changed_by_emp_id)
    VALUES (p_tenant_id, p_employee_id, r.effective_on, r.new_base_salary, s.base_salary, nullif(btrim(coalesce(p_reason, '')), ''), p_actor_emp_id)
    RETURNING id INTO v_adj_id;
  END IF;

  IF s.labor_insured_salary IS DISTINCT FROM p_labor::numeric
     OR s.health_insured_salary IS DISTINCT FROM p_health::numeric
     OR v_prev_pension IS DISTINCT FROM v_next_pension THEN
    INSERT INTO public.insured_salary_changes (
      tenant_id, employee_id, effective_on,
      labor_insured_salary, health_insured_salary, pension_wage,
      prev_labor_insured_salary, prev_health_insured_salary, prev_pension_wage,
      note, created_by_emp_id
    ) VALUES (
      p_tenant_id, p_employee_id, r.effective_on,
      p_labor, p_health, v_next_pension,
      round(s.labor_insured_salary)::integer, round(s.health_insured_salary)::integer, v_prev_pension,
      nullif(btrim(coalesce(p_note, '')), ''), p_actor_emp_id
    ) RETURNING id INTO v_ins_id;
  END IF;

  UPDATE public.salary_raises
     SET status = 'completed',
         completed_period = p_completed_period,
         completed_at = v_now,
         completed_by_emp_id = p_actor_emp_id,
         prev_base_salary = s.base_salary,
         prev_hourly_wage = s.hourly_wage,
         prev_labor_insured_salary = round(s.labor_insured_salary)::integer,
         prev_health_insured_salary = round(s.health_insured_salary)::integer,
         prev_pension_wage = v_prev_pension,
         new_labor_insured_salary = p_labor,
         new_health_insured_salary = p_health,
         new_pension_wage = CASE WHEN p_pension IS NOT NULL THEN p_pension ELSE r.new_pension_wage END,
         updated_at = v_now
   WHERE id = r.id;

  INSERT INTO public.audit_logs (tenant_id, table_name, record_id, action, old_row, new_row, db_user, actor_emp_id, context)
  VALUES (
    p_tenant_id, 'salary_structures', s.id, 'UPDATE',
    jsonb_build_object('base_salary', s.base_salary, 'labor_insured_salary', s.labor_insured_salary,
      'health_insured_salary', s.health_insured_salary, 'pension_wage', v_prev_pension, 'hourly_wage', s.hourly_wage),
    jsonb_build_object('base_salary', r.new_base_salary, 'labor_insured_salary', p_labor, 'health_insured_salary', p_health,
      'pension_wage', v_next_pension, 'hourly_wage', v_hourly,
      'salary_raise_id', r.id, 'completed_period', p_completed_period),
    current_user, p_actor_emp_id,
    'complete_salary_raise 調薪完成（調薪中 ' || r.start_period || ' 起，' || p_completed_period || ' 起套用新本薪／新投保）'
  );

  RETURN jsonb_build_object(
    'id', r.id, 'status', 'completed', 'completed_period', p_completed_period, 'completed_at', v_now,
    'salary_adjustment_id', v_adj_id, 'insured_change_id', v_ins_id,
    'hourly_kept', v_hourly_kept, 'hourly_wage', v_hourly
  );
END;
$$;

REVOKE ALL ON FUNCTION public.complete_salary_raise(uuid, uuid, uuid, uuid, text, integer, integer, integer, numeric, text, text) FROM PUBLIC;
DO $$ BEGIN
  REVOKE ALL ON FUNCTION public.complete_salary_raise(uuid, uuid, uuid, uuid, text, integer, integer, integer, numeric, text, text) FROM anon, authenticated;
EXCEPTION WHEN undefined_object THEN NULL; END $$;
DO $$ BEGIN
  GRANT EXECUTE ON FUNCTION public.complete_salary_raise(uuid, uuid, uuid, uuid, text, integer, integer, integer, numeric, text, text) TO service_role;
EXCEPTION WHEN undefined_object THEN NULL; END $$;

NOTIFY pgrst, 'reload schema';
