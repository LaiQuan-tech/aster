-- 2026-12-27 廠商多筆承辦窗口（本檔 ＝ sql/0201；接 sql/0200）。
--
-- 業主：進公司明細後，承辦窗口要可以一筆一筆新增。
-- vendors.contacts：jsonb 陣列 [{name,title,mobile}]，由 PUT /vendors/:id/contacts 整份寫入，
-- 同步把第一筆寫回 contact_name/title/mobile（搜尋與舊畫面相容，舊欄位不刪）。
-- 回填：現有 contact_name/title/mobile 任一有值者，轉成 contacts 第一筆（原值照抄，含混著分機的姓名）。
--
-- 可重跑：欄位 IF NOT EXISTS；回填只碰 contacts 仍為 NULL 的列，不覆寫已編輯的多筆資料。
-- API 在本檔未套前：列表/內頁照常（窗口以舊欄位合成一筆顯示），存多筆回 409 migration_required。
BEGIN;
ALTER TABLE public.vendors ADD COLUMN IF NOT EXISTS contacts jsonb;
UPDATE public.vendors
SET contacts = jsonb_build_array(jsonb_build_object(
  'name', contact_name,
  'title', title,
  'mobile', mobile
))
WHERE contacts IS NULL
  AND (contact_name IS NOT NULL OR title IS NOT NULL OR mobile IS NOT NULL);
COMMIT;
