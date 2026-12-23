-- 2026-12-24 法定假別超額拆段（本檔 ＝ migrations/0150）。
--
-- 1. leave_requests.statutory_split：家庭照顧假、婚／喪／產檢／陪產假超過法定日數、改以事假（不給薪）計的部分
--    （{kind, toLeaveTypeId, entries:[{date,hours}], hours, debits:[{bucketId,hours}]}）。最終核准時由 API 寫入，退回時照 debits 沖回；
--    null＝沒有拆。以前核准的單維持 null，不回頭改。
-- 2. leave_requests.statutory_event_date：事件日期（結婚登記、往生、預產／分娩），同一天的假單算同一次額度；null＝沒填。
--
-- 只有 ADD COLUMN（可為 null），不刪、不改任何既有資料。可重跑。先推程式、後跑本檔也可以：欄位不存在時 API 不拆段、照原樣核准。

ALTER TABLE public.leave_requests ADD COLUMN IF NOT EXISTS statutory_split jsonb;
ALTER TABLE public.leave_requests ADD COLUMN IF NOT EXISTS statutory_event_date date;

COMMENT ON COLUMN public.leave_requests.statutory_split IS
  '超過法定額度、改以事假計的逐日時數 {kind, toLeaveTypeId, entries, hours, debits}；最終核准時寫入，退回時照 debits 沖回後清成 null';
COMMENT ON COLUMN public.leave_requests.statutory_event_date IS
  '法定假事件日期（結婚登記、往生、預產／分娩）；同一天的婚／喪／產檢／陪產假算同一次額度';
