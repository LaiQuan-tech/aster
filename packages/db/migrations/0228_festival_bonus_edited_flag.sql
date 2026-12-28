-- 2026-12-28 三節獎金：① 「實發金額有手動改過」旗標，重新產生名單時不覆蓋；
-- ② 同租戶＋員工＋節日＋年度只能有一列。可重跑。
-- 未套用時：API 退回用「金額是不是還等於建議值」判斷有沒有改過，其他照常。
-- ② 本來就由 migration 0050 建過；這裡只在缺的時候補。已有重複資料就只提示、不建、不刪任何資料
--   （API 發放時另外會擋下有重複列的人）。
BEGIN;

ALTER TABLE public.festival_bonuses
  ADD COLUMN IF NOT EXISTS final_amount_edited boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN public.festival_bonuses.final_amount_edited IS
  '實發金額有手動改過（sql/0228）；重新產生名單時不可用新建議值覆蓋。';

-- 既有草稿：金額跟建議值不同＝手動改過。已發放的列凍結，不碰。
UPDATE public.festival_bonuses
   SET final_amount_edited = true
 WHERE status = 'draft'
   AND NOT final_amount_edited
   AND final_amount IS NOT NULL
   AND final_amount IS DISTINCT FROM suggested_amount;

DO $$
DECLARE
  v_groups integer;
BEGIN
  SELECT count(*) INTO v_groups FROM (
    SELECT 1 FROM public.festival_bonuses
     GROUP BY tenant_id, employee_id, festival, year
    HAVING count(*) > 1
  ) d;
  IF v_groups > 0 THEN
    RAISE NOTICE '三節獎金有 % 組重複資料（同一人同一節日同一年），唯一鍵沒有建立；請人工確認後再重跑本檔', v_groups;
  ELSE
    CREATE UNIQUE INDEX IF NOT EXISTS festival_bonuses_tenant_emp_festival_year_uq
      ON public.festival_bonuses (tenant_id, employee_id, festival, year);
  END IF;
END $$;

COMMIT;

NOTIFY pgrst, 'reload schema';
