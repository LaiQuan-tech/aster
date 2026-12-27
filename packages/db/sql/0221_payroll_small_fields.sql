-- 2026-12-27 I-14：健保眷屬備註；勞健保自付額手填覆寫。
--   nhi_dependents.note                      眷屬備註（員工與 HR 都可填），不影響計費
--   salary_structures.labor_premium_override 勞保自付額手填（元／月）；NULL＝照級距自動算，0＝不扣
--   salary_structures.health_premium_override 健保自付額手填（元／月，已含眷屬）；NULL＝自動算
--   salary_structures.premium_override_reason 手填原因（API 必填）
-- 稽核：兩張表都已掛 audit_all，新欄位自動進 old_row／new_row；API 另寫一筆語意稽核。
-- 未套用時：備註與手填回 503／409 提示待套用，其餘照舊。可重跑。
BEGIN;
ALTER TABLE public.nhi_dependents ADD COLUMN IF NOT EXISTS note text;
ALTER TABLE public.salary_structures ADD COLUMN IF NOT EXISTS labor_premium_override numeric CHECK (labor_premium_override >= 0);
ALTER TABLE public.salary_structures ADD COLUMN IF NOT EXISTS health_premium_override numeric CHECK (health_premium_override >= 0);
ALTER TABLE public.salary_structures ADD COLUMN IF NOT EXISTS premium_override_reason text;
COMMIT;
