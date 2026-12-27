-- 2026-12-27 健保眷屬加保／退保日（本檔 ＝ sql/0210；0204–0206 已被平行作業使用，
-- 0207–0209 留給平行作業，故跳號用 0210，避免撞號）。
--
-- 業主：「員工新增自己的眷屬，掛在他的這邊勞健保，這些勞健保也要能夠聯動到
-- 每個月的薪資明細表當中……確定系統結算的薪資是正確的。」
--
-- 原本 nhi_dependents 只有 insured 布林：薪資結算不分月份一律計入投保中的眷屬。
-- 缺口：下個月才加保的眷屬會被提前扣、本月退保的眷屬重跑舊月份會消失、
-- 退保後明細刪掉就沒有歷史。本檔加兩個日期欄：
--   enrolled_from 加保日（NULL＝一直都在保，舊資料行為不變）
--   enrolled_to   退保日（NULL＝仍在保；當日仍在保，見下方計費規則）
-- 計費規則（健保法 §30 第 2 項，與員工本人 insuranceCoverageFor 同口徑，
-- services/nhi-dependents-count.ts nhiDependentBillableInPeriod）：
--   • 加保當月起繳全月（月中加保也繳整月）
--   • 退保當月免繳；退保日是月底最後一日（月底仍在保）→ 當月照繳
-- 薪資結算（loadPayrollInputs）依薪資月份逐月判斷，試算與正式執行同一條路。
-- 眷口計費上限 3 口、費率 5.17% 自付 30% 仍由 @hr/rules 裁切／計算，本檔不動。
-- 異動稽核：nhi_dependents 已掛 audit_all trigger（sql/0041），新增欄位自動進
-- old_row/new_row；API 另寫語意稽核（誰、從員工端或 HR 端改的）。
--
-- 可重跑：ADD COLUMN IF NOT EXISTS、約束先查再加、索引 IF NOT EXISTS。
-- 未套用時 API 降級：探測不到欄位 → 退回舊行為（insured=true 全計），
-- 員工端／HR 端帶日期的寫入回 503 提示待套用，不崩、不默默吞掉日期。
BEGIN;

ALTER TABLE public.nhi_dependents ADD COLUMN IF NOT EXISTS enrolled_from date;
ALTER TABLE public.nhi_dependents ADD COLUMN IF NOT EXISTS enrolled_to date;

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'nhi_dependents_enrollment_range'
       AND conrelid = 'public.nhi_dependents'::regclass
  ) THEN
    ALTER TABLE public.nhi_dependents
      ADD CONSTRAINT nhi_dependents_enrollment_range
      CHECK (enrolled_from IS NULL OR enrolled_to IS NULL OR enrolled_to >= enrolled_from);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS nhi_dependents_tenant_employee_idx
  ON public.nhi_dependents (tenant_id, employee_id);

COMMENT ON COLUMN public.nhi_dependents.enrolled_from IS
  '健保眷屬加保日。NULL＝一直都在保（舊資料）。加保當月起計入薪資健保自付額（整月）。';
COMMENT ON COLUMN public.nhi_dependents.enrolled_to IS
  '健保眷屬退保日（當日仍在保）。NULL＝仍在保。退保當月免計；退保日為月底最後一日則當月照計（健保法 §30）。';

COMMIT;
