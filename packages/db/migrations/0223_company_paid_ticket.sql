-- 2026-12-27 I-14：公出／出差單的「公司代刷車票」註記（例：高鐵台北－左營來回，公司卡）。
-- 只是註記，不改任何金額：簽核人看得到，員工報銷綁這趟時會提醒不要再報同一張票。
-- 未套用時：畫面不顯示這一欄，送單照舊。可重跑。
BEGIN;
ALTER TABLE public.leave_requests ADD COLUMN IF NOT EXISTS company_paid_ticket text;
COMMIT;
