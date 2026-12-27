-- 2026-12-27 I-14：請款期別的「發票狀態」「入帳狀態」獨立成兩欄（0914 會議：兩件事拆兩欄）。
-- 用 GENERATED 欄位：由發票號碼／開票日、入帳日／實收金額算出，資料庫保證和日期同步，沒有人能單獨改錯。
--   invoice_status  not_required（技師公會代墊，不開發票）| pending 未開票 | issued 已開票
--   deposit_status  pending 未入帳 | partial 部分入帳 | received 已入帳
-- 判斷規則同 apps/api/src/services/billing-status.ts（API 回應由那邊算，不依賴本檔是否套用）。可重跑。
BEGIN;
ALTER TABLE public.project_billings ADD COLUMN IF NOT EXISTS invoice_status text GENERATED ALWAYS AS (
  CASE
    WHEN invoiced_on IS NOT NULL OR coalesce(invoice_no, '') <> '' THEN 'issued'
    WHEN kind = 'guild_advance' THEN 'not_required'
    ELSE 'pending'
  END
) STORED;
ALTER TABLE public.project_billings ADD COLUMN IF NOT EXISTS deposit_status text GENERATED ALWAYS AS (
  CASE
    WHEN received_on IS NULL THEN 'pending'
    WHEN received_amount < CASE WHEN billed_on IS NOT NULL THEN billed_amount ELSE coalesce(override_amount, calculated_amount) END THEN 'partial'
    ELSE 'received'
  END
) STORED;
CREATE INDEX IF NOT EXISTS project_billings_status_idx
  ON public.project_billings (tenant_id, invoice_status, deposit_status) WHERE deleted_at IS NULL;
COMMIT;
