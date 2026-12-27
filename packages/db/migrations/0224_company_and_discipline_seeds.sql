-- 2026-12-27（I-15）：五家關係企業與下包 22 科目種子。可重跑：只補缺的，不改、不刪既有資料。

-- 1) 五家公司：只種在「已經有亞斯特這家公司、或租戶名稱含亞斯特」的租戶，不影響其他租戶。
--    同一租戶已有名稱含該字樣的公司（例：全名「○○設計顧問有限公司」）就略過，不會建出第二家。
--    統編、銀行帳戶一律留空：全名與統編待公司提供後，到「公司設定」補上。
INSERT INTO public.companies (tenant_id, name, is_default, note)
SELECT t.id, v.name, false, '系統預先建立：公司全名、統一編號、匯款帳戶待補'
FROM public.tenants t
CROSS JOIN (VALUES ('亞斯特'), ('維安'), ('紅爐'), ('龍權'), ('偉成')) AS v(name)
WHERE (
    t.name LIKE '%亞斯特%'
    OR EXISTS (SELECT 1 FROM public.companies a WHERE a.tenant_id = t.id AND a.name LIKE '%亞斯特%')
  )
  AND NOT EXISTS (SELECT 1 FROM public.companies c WHERE c.tenant_id = t.id AND c.name LIKE '%' || v.name || '%')
ON CONFLICT DO NOTHING;

-- 2) 下包專業科目 22 科（名單同 apps/api/src/services/option-lists.ts）。前 7 科是會議規格寫到的，
--    其餘 15 科是系統先補的常見科目，**待公司確認**；後台「選項清單」可改名、停用、刪除。
--    同代碼或同名稱已存在就略過（含已停用的，不會重新啟用）。
INSERT INTO public.option_items (tenant_id, list_key, code, label, sort_order)
SELECT t.id, 'subcontract_discipline', v.code, v.label, v.sort_order
FROM public.tenants t
CROSS JOIN (VALUES
  ('electrical', '電機', 10),
  ('hvac', '空調', 20),
  ('fire', '消防', 30),
  ('sewage', '汙水', 40),
  ('low_voltage', '弱電', 50),
  ('plumbing_electrical', '水電', 60),
  ('green_building', '綠建築', 70),
  ('structure', '結構', 80),
  ('geotechnical', '大地', 90),
  ('borehole', '地質鑽探', 100),
  ('survey', '測量', 110),
  ('soil_water', '水土保持', 120),
  ('traffic', '交通', 130),
  ('landscape', '景觀', 140),
  ('interior', '室內裝修', 150),
  ('water_supply', '給排水', 160),
  ('lighting', '照明', 170),
  ('elevator', '電梯', 180),
  ('mechanical_parking', '機械停車', 190),
  ('smart_building', '智慧建築', 200),
  ('accessibility', '無障礙設施', 210),
  ('eia', '環境影響評估', 220)
) AS v(code, label, sort_order)
ON CONFLICT DO NOTHING;
