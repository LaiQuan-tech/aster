-- 2026-12-27 員工生命週期狀態簡化（本檔 ＝ sql/0203；接 sql/0202 專案看板）。
--
-- 盤點結論（docs/員工生命週期狀態盤點.md）：employees 只存三個事實——
-- hire_date（到職日）、terminated_at（離職日／最後上班日）、
-- status（帳號／權限開關 active|inactive，不是「在不在職」）。
-- 階段（未到職／在職／已排定離職／已停用／已離職）由程式推導
-- （@hr/rules deriveEmploymentState），不新增欄位存它。系統沒有試用期欄位。
-- 本檔只做：正規化舊 status 值＋CHECK、對齊兩個可推導的投影欄位、加註解。
-- 不刪任何欄位、不刪任何列；舊欄位全部保留相容。
--
-- 套用前建議先看現況（有認不得的 status 值時，它們會被正規化成 inactive，
-- 與現行權限閘門「非 active 一律收權限」的語意相同，但原字串會消失）：
--   SELECT status, count(*) FROM public.employees GROUP BY status;
--
-- 可重跑：UPDATE 只碰不一致的列；CHECK 用 DO block 檢查存在才加；
-- onboardings／candidates／offers 不存在的庫（極舊）自動跳過該段。
-- 程式在本檔未套前照常運作（寫入端已收斂 status、推導不依賴本檔），
-- 本檔是把 DB 層也收斂到同一口徑，防未來其他寫入路徑再寫進怪值。
BEGIN;

-- 1) employees.status 正規化：大小寫／空白變體與舊同義字收斂成 active/inactive。
--    'terminated'/'disabled'/'resigned'/'left' 在所有既有判斷裡本來就被當成
--    非 active；空字串在權限閘門也是非 active（顯示端舊邏輯視同 active，
--    正規化後兩邊一致）。其餘認不得的值一律 inactive（保留現行閘門語意）。
UPDATE public.employees
SET status = CASE
  WHEN lower(btrim(status)) = 'active' THEN 'active'
  ELSE 'inactive'
END
WHERE status NOT IN ('active', 'inactive');

-- 2) status 合法值 CHECK（正規化後全表都符合，可直接 VALIDATE 過）。
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'employees_status_chk'
      AND conrelid = 'public.employees'::regclass
  ) THEN
    ALTER TABLE public.employees
      ADD CONSTRAINT employees_status_chk CHECK (status IN ('active', 'inactive'));
  END IF;
END $$;

COMMENT ON COLUMN public.employees.status IS
  '帳號／權限開關：active|inactive。inactive 只收回管理／簽核權限、不停用登入；不是在不在職（階段由 hire_date+terminated_at+status 推導，見 @hr/rules deriveEmploymentState）';
COMMENT ON COLUMN public.employees.hire_date IS
  '到職日。NULL＝舊資料沒填（視為一直在職）；未來日期＝未到職';
COMMENT ON COLUMN public.employees.terminated_at IS
  '離職日（最後上班日）。NULL＝沒排定離職；未來日期＋status=active＝已排定離職、到期前照常上班；早於 hire_date＝上一段任職殘留，推導時忽略';

-- 3) onboardings.status 是可推導的重複欄位（completed ⇔ employee_id 有值），
--    且該表已無程式讀寫（報到改走 offers→建員工）。只對齊不一致的列＋標 deprecated，
--    不刪表不刪欄（歷史報到紀錄保留）。completed 但沒連結員工的列不動（無法推導真相）。
DO $$
BEGIN
  IF to_regclass('public.onboardings') IS NOT NULL THEN
    UPDATE public.onboardings
    SET status = 'completed'
    WHERE status = 'pending' AND employee_id IS NOT NULL;
    COMMENT ON COLUMN public.onboardings.status IS
      'deprecated（2026-12-27）：可由 employee_id 是否有值推導，且本表已無程式讀寫；保留歷史資料，不要再寫入';
  END IF;
END $$;

-- 4) candidates.status 的 offered/hired 是 offers.status 的投影：回填歷史不一致。
--    只往前推：有 accepted offer → hired（rejected 不覆寫）；
--    有 sent offer 且還在 new/screening/interviewing → offered。
DO $$
BEGIN
  IF to_regclass('public.candidates') IS NOT NULL
     AND to_regclass('public.offers') IS NOT NULL THEN
    UPDATE public.candidates c
    SET status = 'hired'
    WHERE c.status <> 'hired' AND c.status <> 'rejected'
      AND EXISTS (
        SELECT 1 FROM public.offers o
        WHERE o.candidate_id = c.id AND o.tenant_id = c.tenant_id
          AND o.status = 'accepted'
      );
    UPDATE public.candidates c
    SET status = 'offered'
    WHERE c.status IN ('new', 'screening', 'interviewing')
      AND EXISTS (
        SELECT 1 FROM public.offers o
        WHERE o.candidate_id = c.id AND o.tenant_id = c.tenant_id
          AND o.status = 'sent'
      );
    COMMENT ON COLUMN public.candidates.status IS
      '招募管線：new|screening|interviewing|offered|hired|rejected。offered/hired 是 offers.status 的投影（API 同步、只往前推），不要手動改那兩態';
  END IF;
END $$;

-- 5) salary_structures.allowances 已被 employee_fixed_allowances 取代、引擎不再讀，
--    只標 deprecated（舊資料可能有值，不刪欄、不清值）。
DO $$
BEGIN
  IF to_regclass('public.salary_structures') IS NOT NULL THEN
    COMMENT ON COLUMN public.salary_structures.allowances IS
      'deprecated（2026-12-27）：固定津貼真相是 employee_fixed_allowances 表，本 jsonb 薪資引擎不再讀；保留舊資料，不要再寫入新津貼';
  END IF;
END $$;

COMMIT;

-- 套用後驗證（應全部回 0 列）：
--   SELECT status, count(*) FROM public.employees
--    WHERE status NOT IN ('active', 'inactive') GROUP BY status;
--   SELECT count(*) FROM public.onboardings
--    WHERE status = 'pending' AND employee_id IS NOT NULL;
--   SELECT count(*) FROM public.candidates c
--    WHERE c.status NOT IN ('hired', 'rejected')
--      AND EXISTS (SELECT 1 FROM public.offers o
--                   WHERE o.candidate_id = c.id AND o.tenant_id = c.tenant_id
--                     AND o.status = 'accepted');
