-- 2026-12-03 付款階段可上下拖曳排序（本檔 ＝ sql/0112 ＝ migration 0122；接 0121 ＝ sql/0111）。
--
-- 申請單付款階段改成可拖曳排序，存檔時既有期別的 installment_no 會整批重排。PUT /projects/:id/billings
-- 原本逐列 UPDATE：兩期互換號碼（4→5、5→4）時，第一筆就撞 project_billings_no_uq（partial unique index，
-- 不能 DEFERRABLE），後端記成 update_failed、整份期程只寫一半。
--
-- renumber_project_billings(tenant, project, items)：同一交易內先把要改號的列移到負號暫存、再寫最終號碼，
-- 全成全敗。items = [{"id": uuid, "installment_no": int}, ...]，只放「號碼要變」的既有列。
--   • 列不屬此租戶／專案、或已刪除 → P0002（不寫任何列）
--   • 最終號碼與其他未刪除期別撞號 → 23505（整筆回滾）
-- 只動 installment_no，不動金額、請款、開票欄位；稽核觸發器照常記錄每一列的改號。
-- 只給 service_role、security definer、search_path 固定。只有 DDL，不動資料列；可重跑。

CREATE OR REPLACE FUNCTION public.renumber_project_billings(
  p_tenant_id uuid,
  p_project_id uuid,
  p_items jsonb
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_count integer;
  v_found integer;
  v_item jsonb;
  v_i integer := 0;
BEGIN
  v_count := jsonb_array_length(coalesce(p_items, '[]'::jsonb));
  IF v_count = 0 THEN
    RETURN 0;
  END IF;

  SELECT count(*) INTO v_found
    FROM public.project_billings b
   WHERE b.tenant_id = p_tenant_id
     AND b.project_id = p_project_id
     AND b.deleted_at IS NULL
     AND b.id IN (SELECT (e->>'id')::uuid FROM jsonb_array_elements(p_items) e);
  IF v_found <> v_count THEN
    RAISE EXCEPTION 'renumber_project_billings: billing not found' USING ERRCODE = 'P0002';
  END IF;

  -- 第一段：全部移到負號暫存，讓出號碼（負號不會與任何正常期別相撞）。
  FOR v_item IN SELECT e FROM jsonb_array_elements(p_items) e LOOP
    v_i := v_i + 1;
    UPDATE public.project_billings
       SET installment_no = -v_i
     WHERE tenant_id = p_tenant_id AND project_id = p_project_id AND id = (v_item->>'id')::uuid;
  END LOOP;

  -- 第二段：寫最終號碼。撞到其他未刪除期別 → 23505，整筆回滾。
  FOR v_item IN SELECT e FROM jsonb_array_elements(p_items) e LOOP
    UPDATE public.project_billings
       SET installment_no = (v_item->>'installment_no')::integer
     WHERE tenant_id = p_tenant_id AND project_id = p_project_id AND id = (v_item->>'id')::uuid;
  END LOOP;

  RETURN v_count;
END;
$$;

REVOKE ALL ON FUNCTION public.renumber_project_billings(uuid, uuid, jsonb) FROM PUBLIC;
DO $$ BEGIN
  REVOKE ALL ON FUNCTION public.renumber_project_billings(uuid, uuid, jsonb) FROM anon, authenticated;
EXCEPTION WHEN undefined_object THEN NULL; END $$;
DO $$ BEGIN
  GRANT EXECUTE ON FUNCTION public.renumber_project_billings(uuid, uuid, jsonb) TO service_role;
EXCEPTION WHEN undefined_object THEN NULL; END $$;
