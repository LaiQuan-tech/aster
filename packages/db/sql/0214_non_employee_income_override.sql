-- 2026-12-27 非員工所得：扣繳稅額、補充保費可由人資手動修改（本檔 ＝ sql/0214；接 non_employee_income）。
--
--   tax_withheld / supplementary_premium            最終數字（申報匯出照舊讀這兩欄）
--   calculated_tax_withheld / calculated_supplementary_premium  系統算的數字（改給付金額或扣繳率時只重算這兩欄）
--   withhold_rate         建立時用的扣繳率（之後重算系統數字要用）
--   override_reason       人工改扣繳或補充保費的原因；NULL＝沒改過
--   overridden_by_emp_id / overridden_at  誰、什麼時候改的
--   updated_at            最後修改時間
-- 舊資料新欄位都是 NULL：程式視為「沒改過，系統數字＝現有數字」，不回填（避免洗一批稽核紀錄）。
-- 鎖（程式端）：給付日所在月份已發薪鎖定就不能修改（新增不擋）。扣繳稅額、補充保費只收整數元。
-- 未套用時：新增照舊、修改功能回「尚未啟用」，API 會判斷欄位是否存在。可重跑。
BEGIN;

ALTER TABLE public.non_employee_income ADD COLUMN IF NOT EXISTS calculated_tax_withheld numeric;
ALTER TABLE public.non_employee_income ADD COLUMN IF NOT EXISTS calculated_supplementary_premium numeric;
ALTER TABLE public.non_employee_income ADD COLUMN IF NOT EXISTS withhold_rate numeric;
ALTER TABLE public.non_employee_income ADD COLUMN IF NOT EXISTS override_reason text;
ALTER TABLE public.non_employee_income ADD COLUMN IF NOT EXISTS overridden_by_emp_id uuid;
ALTER TABLE public.non_employee_income ADD COLUMN IF NOT EXISTS overridden_at timestamptz;
ALTER TABLE public.non_employee_income ADD COLUMN IF NOT EXISTS updated_at timestamptz;

COMMIT;
