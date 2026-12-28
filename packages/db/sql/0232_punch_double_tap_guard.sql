-- 2026-12-28 打卡連點：兩個請求同時到時只留第一筆（本檔 ＝ sql/0232 ＝ migration 0232；可重跑、不加欄位）。
--
-- 同一員工、同方向（type）、相差不到 1 秒的兩筆自己打卡 → 第二筆報 23505 punch_double_tap；API（POST /punch）收到後
-- 回第一筆的成功結果（200），員工看到的是打卡成功。方向不同、相差 1 秒以上、HR 補登與補打卡單（source = 'manual'）不受影響。
-- 檢查本身出任何錯都放行——打卡永遠不擋。
-- ⚠️ 先部署程式、再套本檔：舊程式不認得這個錯誤，會把連點的第二筆回成 500（第一筆已正常寫入）。
CREATE OR REPLACE FUNCTION public.punch_records_skip_double_tap()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_dup boolean := false;
BEGIN
  IF NEW.source = 'manual' OR NEW.punch_at IS NULL THEN
    RETURN NEW;
  END IF;
  BEGIN
    -- 同一員工的打卡排隊寫：等前一筆寫完才檢查，才看得到它。交易結束自動釋放。
    PERFORM pg_advisory_xact_lock(hashtextextended('punch|' || NEW.tenant_id::text || '|' || NEW.employee_id::text, 0));
    SELECT EXISTS (
      SELECT 1 FROM public.punch_records p
      WHERE p.tenant_id = NEW.tenant_id
        AND p.employee_id = NEW.employee_id
        AND p.type = NEW.type
        AND p.source IS DISTINCT FROM 'manual'
        AND p.punch_at > NEW.punch_at - interval '1 second'
        AND p.punch_at < NEW.punch_at + interval '1 second'
    ) INTO v_dup;
  EXCEPTION WHEN OTHERS THEN
    RETURN NEW;
  END;
  IF v_dup THEN
    RAISE EXCEPTION 'punch_double_tap' USING ERRCODE = 'unique_violation';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.punch_records_skip_double_tap() FROM PUBLIC;

DROP TRIGGER IF EXISTS punch_records_skip_double_tap ON public.punch_records;
CREATE TRIGGER punch_records_skip_double_tap
  BEFORE INSERT ON public.punch_records
  FOR EACH ROW EXECUTE FUNCTION public.punch_records_skip_double_tap();

-- 還原：
--   DROP TRIGGER IF EXISTS punch_records_skip_double_tap ON public.punch_records;
--   DROP FUNCTION IF EXISTS public.punch_records_skip_double_tap();
