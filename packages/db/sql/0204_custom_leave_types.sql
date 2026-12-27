-- 2026-12-27 公司自訂假別（本檔 ＝ sql/0204；接 sql/0203 員工生命週期）。
--
-- 業主：「行事曆要可以再讓公司端新增自己的假別，並且要跟薪資資料連動」。
-- 盤點：假別主檔 leave_types 本來就能新增（名稱／paid／deduct_rate 給薪比例／
-- requires_attachment 必附憑證／statutory_kind 法定對應／disabled_at 停用），
-- 薪資也已依 deduct_rate 扣薪（月薪）或加發給薪假工資（時薪）。
-- 缺的是公司自訂假別的「額度規則、適用對象、行事曆標記顏色、說明」，
-- 本檔只補這幾欄，不動既有欄位與資料：
--
--   quota_period  'month'|'year'|NULL（NULL＝不限額；與 quota_days 同進同出）
--   quota_days    每期可請天數（可小數，如 0.5）；NULL＝不限額
--   applies_to    'all' 全公司（預設）|'departments' 指定部門|'employees' 指定員工
--   department_ids / employee_ids  適用名單（比照 special_leave_days 的 scope 慣例）
--   color         行事曆標記顏色 #rrggbb；NULL＝前端用預設色
--   note          說明（ESS 請假時顯示給員工看）；NULL＝不顯示
--
-- 法定假別（statutory_kind 有值、或名稱／代碼對上法定假別）不套用額度與
-- 適用對象（@hr/rules leaveTypeAppliesToEmployee／customLeaveQuota 判斷，
-- API 寫入時也擋）：法定權利不能用公司設定縮小。給薪比例照舊 deduct_rate，
-- 法定假別仍受「不得比法定不利」的既有檢查保護。
--
-- 可重跑：加欄 IF NOT EXISTS、CHECK 用 DO block 檢查存在才加；不回填
-- （既有假別 quota 兩欄 NULL＝不限額、applies_to 預設 'all'，行為與套用前相同）。
-- 未套用時 API 降級（比照 0200–0203）：假別清單照常（新欄位回預設值、
-- customLeaveAvailable=false 提示待套用）；建立／編輯帶了額度、適用對象、
-- 顏色或說明回 409 migration_required，整筆不寫；只改名稱／給薪等舊欄位照常。
BEGIN;

ALTER TABLE public.leave_types
  ADD COLUMN IF NOT EXISTS quota_period text,
  ADD COLUMN IF NOT EXISTS quota_days numeric(6,2),
  ADD COLUMN IF NOT EXISTS applies_to text NOT NULL DEFAULT 'all',
  ADD COLUMN IF NOT EXISTS department_ids uuid[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS employee_ids uuid[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS color text,
  ADD COLUMN IF NOT EXISTS note text;

DO $$ BEGIN
  ALTER TABLE public.leave_types ADD CONSTRAINT leave_types_quota_period_chk
    CHECK (quota_period IS NULL OR quota_period IN ('month', 'year'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE public.leave_types ADD CONSTRAINT leave_types_quota_days_chk
    CHECK (quota_days IS NULL OR (quota_days > 0 AND quota_days <= 366));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
-- 額度期間與天數同進同出：只填一半視為設定錯誤，擋在 DB 層。
DO $$ BEGIN
  ALTER TABLE public.leave_types ADD CONSTRAINT leave_types_quota_pair_chk
    CHECK ((quota_period IS NULL) = (quota_days IS NULL));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE public.leave_types ADD CONSTRAINT leave_types_applies_to_chk
    CHECK (applies_to IN ('all', 'departments', 'employees'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE public.leave_types ADD CONSTRAINT leave_types_color_chk
    CHECK (color IS NULL OR color ~ '^#[0-9a-fA-F]{6}$');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE public.leave_types ADD CONSTRAINT leave_types_note_chk
    CHECK (note IS NULL OR char_length(note) <= 500);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

COMMENT ON COLUMN public.leave_types.quota_period IS
  '公司自訂假別額度期間：month|year，NULL＝不限額（與 quota_days 同進同出；法定假別不套用）';
COMMENT ON COLUMN public.leave_types.quota_days IS
  '公司自訂假別每期可請天數（可小數）；NULL＝不限額。送單時以已核准＋簽核中＋本單檢查，超過擋下';
COMMENT ON COLUMN public.leave_types.applies_to IS
  '公司自訂假別適用對象：all 全公司|departments 指定部門|employees 指定員工（法定假別不套用）';
COMMENT ON COLUMN public.leave_types.department_ids IS
  'applies_to=departments 時的部門 id 名單';
COMMENT ON COLUMN public.leave_types.employee_ids IS
  'applies_to=employees 時的員工 id 名單';
COMMENT ON COLUMN public.leave_types.color IS
  '行事曆標記顏色 #rrggbb；NULL＝前端預設色';
COMMENT ON COLUMN public.leave_types.note IS
  '假別說明，ESS 請假時顯示；NULL＝不顯示';

COMMIT;

-- 套用後驗證（應全部回 0 列）：
--   SELECT id FROM public.leave_types
--    WHERE (quota_period IS NULL) <> (quota_days IS NULL);
--   SELECT id FROM public.leave_types
--    WHERE applies_to NOT IN ('all', 'departments', 'employees');
