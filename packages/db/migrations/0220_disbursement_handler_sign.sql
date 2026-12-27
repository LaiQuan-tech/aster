-- 2026-12-27 I-13：放款單的「承辦簽收」（誰、什麼時候確認收到貨／服務並核對金額）。
-- 流程：承辦在員工端建放款草稿並簽收 → 經理 → 會計 → 老闆 → 放款。簽核關卡沿用 disbursement_approval_steps，
-- 這三欄只記承辦這一步；handler_name 是當時姓名快照。會計自己建的單與舊單三欄都是 NULL。
-- 未套用時：API 照樣可建單，承辦簽收改記在放款單備註。可重跑。
BEGIN;
ALTER TABLE public.disbursements ADD COLUMN IF NOT EXISTS handler_emp_id uuid REFERENCES public.employees(id);
ALTER TABLE public.disbursements ADD COLUMN IF NOT EXISTS handler_name text;
ALTER TABLE public.disbursements ADD COLUMN IF NOT EXISTS handler_signed_at timestamptz;
COMMIT;
