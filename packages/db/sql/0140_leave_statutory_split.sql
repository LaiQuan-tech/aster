-- 2026-12-24 法定假別（本檔 ＝ migrations/0150）。
--
-- 1. leave_requests.statutory_split（jsonb）：放同一張單的三種資料，互不覆蓋——
--      relation：與往生者的關係（喪假；決定 8／6／3 日）。
--      confirmed：員工確認過的拆分 {at, byEmpId, toLeaveTypeId, entries:[{date,hours}], hours}；沒確認、或實際要拆的不同 → 不能核准。
--      kind, toLeaveTypeId, entries, hours, debits:[{bucketId,hours}]：最終核准時實際改以事假計的部分；退回時照 debits 沖回後移除。
--    以前核准的單維持 null，不回頭改。
-- 2. leave_requests.statutory_event_date：事件日期（結婚登記、往生、預產／分娩）；null＝沒填。
-- 3. leave_types.statutory_kind：允許值由 sick／menstrual 擴為全部法定種類（HR 在後台指定自訂假別對應哪一種）。
-- 4. leave_types.disabled_at：停用的假別（法定假別不刪除，只停用；自動補齊不會再建回來）。null＝使用中。
-- 5. leave_approval_locks：同一位員工的請假單一次只核准一張（API 寫入，核准完就刪；過期的可接手）。只有 API（service role）存取。
--
-- 只新增欄位／表、放寬 CHECK，不刪、不改任何既有資料。可重跑。先推程式、後跑本檔也可以：欄位不存在時 API 不拆段、照原樣核准。

ALTER TABLE public.leave_requests ADD COLUMN IF NOT EXISTS statutory_split jsonb;
ALTER TABLE public.leave_requests ADD COLUMN IF NOT EXISTS statutory_event_date date;

COMMENT ON COLUMN public.leave_requests.statutory_split IS
  '法定假附加資料：relation 往生者關係、confirmed 員工確認過的拆分、kind/toLeaveTypeId/entries/hours/debits 已核准改以事假計的部分';
COMMENT ON COLUMN public.leave_requests.statutory_event_date IS
  '法定假事件日期（結婚登記、往生、預產／分娩）；判斷是不是同一次事件';

ALTER TABLE public.leave_types ADD COLUMN IF NOT EXISTS disabled_at timestamptz;
COMMENT ON COLUMN public.leave_types.disabled_at IS '停用時間；null＝使用中。停用的假別不能再申請，既有假單照常顯示與計薪';

ALTER TABLE public.leave_types DROP CONSTRAINT IF EXISTS leave_types_statutory_kind_check;
ALTER TABLE public.leave_types ADD CONSTRAINT leave_types_statutory_kind_check CHECK (
  statutory_kind IS NULL OR statutory_kind IN (
    'annual', 'sick', 'menstrual', 'personal', 'family_care', 'marriage', 'bereavement_8', 'bereavement_6', 'bereavement_3',
    'official', 'occupational_injury', 'maternity', 'miscarriage_4w', 'miscarriage_short', 'pregnancy_rest', 'prenatal',
    'paternity', 'parental', 'childcare_leave'
  )
);

CREATE TABLE IF NOT EXISTS public.leave_approval_locks (
  tenant_id uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  employee_id uuid NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  token uuid NOT NULL,
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, employee_id)
);
ALTER TABLE public.leave_approval_locks ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.leave_approval_locks FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.leave_approval_locks TO service_role;
