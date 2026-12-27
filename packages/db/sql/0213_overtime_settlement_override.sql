-- 2026-12-27 加班超額另計：系統金額與手改金額分開存（本檔 ＝ sql/0213；接 sql/0040 overtime_settlements）。
--
-- 原本只有一個 amount：人資改了之後，月表重開／重新核准會把它清掉或蓋掉。改成：
--   calculated_amount    系統依月表算出的金額（重新核准時更新）；缺薪資資料算不出來時為 NULL
--   override_amount      人資手改的金額；NULL＝沒改，照系統金額
--   override_reason      手改的原因（有 override_amount 就必填）
--   overridden_by_emp_id / overridden_at  誰、什麼時候改的
--   amount               最終金額（＝ override_amount，沒有就是 calculated_amount）；報表、首頁、匯出照舊讀這一欄。
--                        月表重開作廢期間 amount 仍歸 0（避免與薪資重複給付），手改金額留在 override_amount。
--                        重新核准時：系統金額和手改當時一樣 → 帶回手改；系統金額變了（超額時數或算法變了）或已無超額 → 手改清掉、提醒重新確認。
-- 鎖：只有「已付款」（forbid_paid_row_mutation）與「月表重開作廢中」不能改；已發薪鎖定的月份不擋（另計本來就是月結後才付現）。
-- 舊資料三個新欄位都是 NULL，不回填。已付款的列有 forbid_paid_row_mutation 凍結，本檔只加欄位、不改任何列。
-- 未套用時：照舊只用 amount，API 會判斷欄位是否存在。可重跑。
BEGIN;

ALTER TABLE public.overtime_settlements ADD COLUMN IF NOT EXISTS calculated_amount numeric(14,2);
ALTER TABLE public.overtime_settlements ADD COLUMN IF NOT EXISTS override_amount numeric(14,2);
ALTER TABLE public.overtime_settlements ADD COLUMN IF NOT EXISTS override_reason text;
ALTER TABLE public.overtime_settlements ADD COLUMN IF NOT EXISTS overridden_by_emp_id uuid;
ALTER TABLE public.overtime_settlements ADD COLUMN IF NOT EXISTS overridden_at timestamptz;
DO $$ BEGIN
  ALTER TABLE public.overtime_settlements ADD CONSTRAINT overtime_settlements_override_reason_chk
    CHECK (override_amount IS NULL OR (override_amount >= 0 AND length(btrim(coalesce(override_reason, ''))) > 0));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

COMMIT;
