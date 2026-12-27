-- 2026-12-27 廠商名冊拖曳排序（本檔 ＝ sql/0200；接 sql/0190）。
--
-- 業主：「序」欄位不顯示，資料上下可以直接拖曳。
-- vendors.sort_order：列表手動順序（小在前），由 POST /vendors/reorder 依拖曳結果批次寫入
-- （位置×10）。NULL＝未排過，列表排在有值者之後、依名稱。Excel「序」（seq）欄位與資料不動。
--
-- 純 DDL、可重跑，不動任何既有資料列。API 在本檔未套前列表照常（依名稱），
-- reorder 回 409 migration_required。
BEGIN;
ALTER TABLE public.vendors ADD COLUMN IF NOT EXISTS sort_order integer;
COMMIT;
