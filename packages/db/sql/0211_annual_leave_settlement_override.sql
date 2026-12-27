-- 2026-12-27 特休折現金額可由人資手動修改（本檔 ＝ sql/0211；接 sql/0204 annual_leave_settlements）。
--
-- 業主規則：系統自動算出的金額，算出來之後管理員都要能再手動修改；同時保留系統原本算的數字與修改原因。
--   amount               最終金額（放進薪資的數字；沒改過時＝系統算的）
--   calculated_amount    系統依勞基法 §38 算出的金額；沒有薪資資料算不出來時為 NULL（金額是人工填的）
--   override_reason      人工改金額的原因；NULL＝沒改過
--   overridden_by_emp_id / overridden_at  誰、什麼時候改的
-- 舊資料 calculated_amount、override_reason 都是 NULL：程式視為「沒改過，系統數字＝amount」，不回填（避免洗一批稽核紀錄）。
-- 鎖（程式端）：放進的那個月薪資單已定稿、或該月已發薪鎖定，就不能再改金額。
-- 未套用時：折現照舊（只是不能改金額），API 會判斷欄位是否存在。可重跑。
BEGIN;

ALTER TABLE public.annual_leave_settlements ADD COLUMN IF NOT EXISTS calculated_amount numeric(12,2);
ALTER TABLE public.annual_leave_settlements ADD COLUMN IF NOT EXISTS override_reason text;
ALTER TABLE public.annual_leave_settlements ADD COLUMN IF NOT EXISTS overridden_by_emp_id uuid;
ALTER TABLE public.annual_leave_settlements ADD COLUMN IF NOT EXISTS overridden_at timestamptz;

COMMIT;
