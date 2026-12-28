-- 2026-12-28 三節獎金一次發放：全成全敗。可重跑。
-- 在同一個交易裡鎖住要發的列，再驗一次（同租戶、仍是草稿、金額沒變且大於 0、沒有離職／停用或已明確勾選），
-- 任何一列不符就 festival_rows_changed，整批不動。回傳實際發放的列 id。
-- 未套用時：API 退回逐列條件式更新，中途失敗會回報哪些已發。
BEGIN;

CREATE OR REPLACE FUNCTION public.pay_festival_bonuses(
  p_tenant_id uuid,
  p_rows jsonb,
  p_paid_on date,
  p_actor_emp_id uuid,
  p_include_inactive uuid[]
) RETURNS uuid[]
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_expected integer := coalesce(jsonb_array_length(p_rows), 0);
  v_ok integer;
  v_ids uuid[];
BEGIN
  IF v_expected = 0 OR p_paid_on IS NULL THEN
    RAISE EXCEPTION 'festival_invalid_input' USING ERRCODE = '22023';
  END IF;

  PERFORM 1 FROM public.festival_bonuses b
   WHERE b.tenant_id = p_tenant_id
     AND b.id IN (SELECT (r->>'id')::uuid FROM jsonb_array_elements(p_rows) r)
   ORDER BY b.id
   FOR UPDATE;

  SELECT count(DISTINCT b.id) INTO v_ok
    FROM jsonb_array_elements(p_rows) r
    JOIN public.festival_bonuses b ON b.id = (r->>'id')::uuid AND b.tenant_id = p_tenant_id
    JOIN public.employees e ON e.id = b.employee_id AND e.tenant_id = p_tenant_id
   WHERE b.status = 'draft'
     AND b.final_amount > 0
     AND b.final_amount = (r->>'final_amount')::numeric
     AND (
       b.employee_id = ANY (coalesce(p_include_inactive, '{}'::uuid[]))
       OR (
         e.status = 'active'
         AND (e.terminated_at IS NULL OR e.terminated_at >= p_paid_on OR e.terminated_at < e.hire_date)
       )
     );
  IF v_ok <> v_expected THEN
    RAISE EXCEPTION 'festival_rows_changed' USING ERRCODE = 'P0001';
  END IF;

  WITH paid AS (
    UPDATE public.festival_bonuses b
       SET status = 'paid', paid_on = p_paid_on, paid_by_emp_id = p_actor_emp_id, updated_at = now()
     WHERE b.tenant_id = p_tenant_id
       AND b.status = 'draft'
       AND b.id IN (SELECT (r->>'id')::uuid FROM jsonb_array_elements(p_rows) r)
    RETURNING b.id
  )
  SELECT array_agg(id) INTO v_ids FROM paid;

  IF coalesce(array_length(v_ids, 1), 0) <> v_expected THEN
    RAISE EXCEPTION 'festival_rows_changed' USING ERRCODE = 'P0001';
  END IF;
  RETURN v_ids;
END;
$$;

COMMENT ON FUNCTION public.pay_festival_bonuses(uuid, jsonb, date, uuid, uuid[]) IS
  '三節獎金發放（sql/0229）：全成全敗；只給 API service_role 呼叫。';

REVOKE ALL ON FUNCTION public.pay_festival_bonuses(uuid, jsonb, date, uuid, uuid[]) FROM PUBLIC;
DO $$ BEGIN
  REVOKE ALL ON FUNCTION public.pay_festival_bonuses(uuid, jsonb, date, uuid, uuid[]) FROM anon, authenticated;
EXCEPTION WHEN undefined_object THEN NULL; END $$;
DO $$ BEGIN
  GRANT EXECUTE ON FUNCTION public.pay_festival_bonuses(uuid, jsonb, date, uuid, uuid[]) TO service_role;
EXCEPTION WHEN undefined_object THEN NULL; END $$;

COMMIT;

NOTIFY pgrst, 'reload schema';
