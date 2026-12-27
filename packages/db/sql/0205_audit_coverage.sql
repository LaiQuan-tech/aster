-- 2026-12-27 稽核紀錄盤點補齊（本檔 ＝ sql/0205；接 sql/0204（自訂假別，平行作業））。
--
-- 業主：「系統所有資料的修改，都要有記錄，現在記在哪邊？管理員要去哪邊查看？」
-- 盤點結果（逐表比對 schema＋sql/ 全部 trigger 宣告，防漏測試
-- apps/api/src/__tests__/audit-coverage.test.ts 逐表守門）：
--   • 紀錄存在 public.audit_logs（append-only，sql/0019），管理員在後台
--     「管理 → 系統維運 → 稽核紀錄」（/admin/audit-logs，HR／platform_admin）查看。
--   • 125 張表裡 98 張已掛 audit trigger（audit_all 全記或 audit_mutations
--     只記 UPDATE/DELETE），本檔補到 100 張；其餘 25 張是下方豁免清單。
--     分潤／申請單版本等利潤敏感表刻意不掛整列 trigger，
--     改由 DB 函式寫「不含金額與人名」的摘要稽核（sql/0080/0081/0109 慣例）。
--   • 本檔補三個真缺口：
--     [A] tenants 的稽核列看不到：tenants 沒有 tenant_id 欄，audit_row()
--         寫出的 tenant_id 是 NULL，稽核頁以 tenant_id 篩選 → 公司設定
--         （功能開關／品牌／老闆設定）的異動紀錄一直存在卻查不到。
--         修法：audit_row() 對 tenants 以 id 本人當 tenant_id。
--         （歷史列 tenant_id 仍是 NULL，append-only trigger 不放行 UPDATE，
--          無法回填；套用本檔之後的新異動就查得到。老闆更換／月結解鎖名單
--          本來就有應用層稽核列，不受影響。）
--     [B] line_file_backups（LINE 收檔備份紀錄）沒掛稽核 → 補 audit_all。
--         attendance_sheet_snapshots（出勤月表快照）只禁刪不稽核 →
--         補 audit_mutations：新增本身就是快照歷史，但竄改／刪除要留痕。
--         tenant_calendar_days（行事曆／假日）與 onboardings（報到流程）
--         原本只記 UPDATE/DELETE → 升 audit_all：新增假日／新增報到流程
--         都是低量業務資料，新增也要知道誰加的。
--     [C] audit_row() 的 record_id 直接把 id 轉 uuid：id 不是 uuid 的表
--         （文字／整數主鍵）一掛 trigger 就會讓業務寫入失敗。改成先驗格式，
--         不是 uuid 就記 NULL（整列仍在 old_row/new_row 裡）。
--
-- 刻意不掛 trigger（有理由，防漏測試的豁免清單逐項寫明）：
--   • audit_logs 自己（append-only）。
--   • 利潤敏感：project_billing_shares／project_billing_bonus_dates／
--     project_billing_bonus_caps／bonus_run_billing_items／
--     project_application_versions —— DB 函式或應用層寫不含金額的摘要。
--   • 憑證與高頻：mcp_tokens／mcp_oauth_codes／mcp_confirmations／
--     mcp_grants／mcp_oauth_clients／mcp_pending_actions —— 不把雜湊與
--     待執行 payload 複製進稽核；授權／金鑰建立與撤銷、待確認建立與決策、
--     MCP 寫入呼叫都由應用層寫摘要稽核（mcp_grants／mcp_calls／
--     mcp_pending_actions）。
--   • 系統狀態與鎖：rate_limits／leave_approval_locks／
--     special_leave_recalc_locks／law_watch_locks／
--     calendar_import_fetch_status／law_watch_sources／law_watch_runs
--     （全域系統表、無 tenant，稽核頁也查不到）；law_watch_changes 的
--     「標為已處理」由應用層以處理者租戶寫稽核。
--   • 個人與通知：personal_notes（私人筆記，內容不該進 HR 看得到的稽核）、
--     user_preferences（個人偏好）、notifications（系統通知，異動只有標已讀）。
--   • 衍生／去重：knowledge_chunks（向量切片，母表 knowledge_documents 已稽核）、
--     vehicle_reminder_log（提醒去重，高頻無業務意義，sql/0075）。
--   • 高量只增不改：punch_records／attendance_days／schedules 維持
--     audit_mutations（列本身就是紀錄，竄改才留痕，同 sql/0019 B 段判準）。
--
-- 可重跑：CREATE OR REPLACE／DROP TRIGGER IF EXISTS 後重建；表不存在時跳過
-- （to_regclass 守門），未套用前 API 不依賴本檔（稽核頁照常，只是上述缺口
-- 在套用後才補上）。
BEGIN;

-- ── [A]+[C] audit_row() 改版：tenants 的 tenant_id＝id；record_id 安全轉型 ──
CREATE OR REPLACE FUNCTION public.audit_row()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_old jsonb;
  v_new jsonb;
  v_any jsonb;
  v_actor uuid;
  v_ctx text;
  v_tenant uuid;
  v_record uuid;
BEGIN
  BEGIN
    v_actor := nullif(current_setting('request.headers', true)::json ->> 'x-actor-emp-id', '')::uuid;
    v_ctx := nullif(current_setting('request.headers', true)::json ->> 'x-actor-route', '');
  EXCEPTION WHEN others THEN
    v_actor := null;
    v_ctx := null;
  END;

  IF TG_OP = 'INSERT' THEN
    v_new := to_jsonb(NEW);
  ELSIF TG_OP = 'DELETE' THEN
    v_old := to_jsonb(OLD);
  ELSE
    v_old := to_jsonb(OLD);
    v_new := to_jsonb(NEW);
  END IF;

  v_any := coalesce(v_new, v_old);

  -- tenants 沒有 tenant_id 欄：它自己就是租戶，稽核列的 tenant_id 記 id 本人，
  -- 否則稽核頁（以 tenant_id 篩選）永遠查不到公司設定的異動。
  v_tenant := nullif(v_any ->> 'tenant_id', '')::uuid;
  IF v_tenant IS NULL AND TG_TABLE_NAME = 'tenants' THEN
    v_tenant := nullif(v_any ->> 'id', '')::uuid;
  END IF;

  -- id 不是 uuid 的表（文字／整數主鍵）record_id 記 NULL，不讓業務寫入失敗。
  IF (v_any ->> 'id') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    v_record := (v_any ->> 'id')::uuid;
  END IF;

  INSERT INTO public.audit_logs
    (tenant_id, table_name, record_id, action, old_row, new_row, db_user, actor_emp_id, context)
  VALUES (
    v_tenant,
    TG_TABLE_NAME,
    v_record,
    TG_OP,
    v_old,
    v_new,
    current_user,
    v_actor,
    v_ctx
  );

  RETURN NULL; -- AFTER trigger，回傳值不被使用
END;
$$;

COMMENT ON FUNCTION public.audit_row() IS
  '把一列的 INSERT/UPDATE/DELETE 寫進 audit_logs（整列 jsonb）。actor_emp_id／context 讀 PostgREST request.headers GUC（x-actor-emp-id／x-actor-route，sql/0033）；tenants 的 tenant_id 記 id 本人（sql/0205，否則公司設定異動在稽核頁查不到）；id 非 uuid 時 record_id 為 NULL。';

-- ── [B] 補掛／升級 trigger ──────────────────────────────────────────
DO $$
DECLARE
  t text;
BEGIN
  -- 全量稽核：LINE 收檔備份紀錄（新增）、行事曆／假日與報到流程（由
  -- audit_mutations 升級，新增也要留痕）；tenants 原本就掛（sql/0033），
  -- 這裡重掛一次確保存在（配合 [A] 的 tenant_id 修法）。
  FOREACH t IN ARRAY ARRAY[
    'tenants',
    'line_file_backups',
    'tenant_calendar_days',
    'onboardings'
  ]
  LOOP
    IF to_regclass('public.' || t) IS NOT NULL THEN
      EXECUTE format('DROP TRIGGER IF EXISTS audit_mutations ON public.%I', t);
      EXECUTE format('DROP TRIGGER IF EXISTS audit_all ON public.%I', t);
      EXECUTE format(
        'CREATE TRIGGER audit_all AFTER INSERT OR UPDATE OR DELETE ON public.%I '
        'FOR EACH ROW EXECUTE FUNCTION public.audit_row()', t);
    END IF;
  END LOOP;

  -- 僅異動稽核：出勤月表快照（新增本身就是歷史，竄改／刪除留痕）。
  FOREACH t IN ARRAY ARRAY[
    'attendance_sheet_snapshots'
  ]
  LOOP
    IF to_regclass('public.' || t) IS NOT NULL THEN
      EXECUTE format('DROP TRIGGER IF EXISTS audit_mutations ON public.%I', t);
      EXECUTE format(
        'CREATE TRIGGER audit_mutations AFTER UPDATE OR DELETE ON public.%I '
        'FOR EACH ROW EXECUTE FUNCTION public.audit_row()', t);
    END IF;
  END LOOP;
END $$;

COMMIT;

-- ── 還原 ────────────────────────────────────────────────────────────
-- DROP TRIGGER IF EXISTS audit_all ON public.line_file_backups;
-- DROP TRIGGER IF EXISTS audit_all ON public.tenant_calendar_days;
-- CREATE TRIGGER audit_mutations AFTER UPDATE OR DELETE ON public.tenant_calendar_days
--   FOR EACH ROW EXECUTE FUNCTION public.audit_row();
-- DROP TRIGGER IF EXISTS audit_all ON public.onboardings;
-- CREATE TRIGGER audit_mutations AFTER UPDATE OR DELETE ON public.onboardings
--   FOR EACH ROW EXECUTE FUNCTION public.audit_row();
-- DROP TRIGGER IF EXISTS audit_mutations ON public.attendance_sheet_snapshots;
-- （audit_row() 不建議還原：舊版讓 tenants 異動查不到、非 uuid 主鍵表掛不上。）
