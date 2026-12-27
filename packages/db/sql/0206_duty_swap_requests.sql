-- 2026-12-27 值日生／總機換班（本檔 ＝ sql/0206；接 sql/0205 稽核盤點，
-- sql/0204 自訂假別為平行作業）。
--
-- 業主：「值日生，要讓員工從手機端就可以自己換班」。
-- 既有排班表 duty_rosters（migration 0050＋sql/0040）一天一職務一人
-- （unique tenant_id+duty_type+work_date），本檔不動它，只加換班申請表：
--
--   duty_swap_requests 一列＝一筆換班申請，三種 mode：
--     swap_date    跟同事互換日期：roster_id（我的）↔ target_roster_id（他的），
--                  同 duty_type；對方同意後兩格 employee_id 互換。
--     ask_person   請特定同事代班：target_emp_id 同意後我的格子改成他（不回換）。
--     open_claim   開放認領：target 皆 NULL，任一同事（非本人）認領後改成他。
--   status：pending → accepted／rejected／cancelled（過期不寫入，API 以
--   work_date < 今天判讀為已過期、不可再處理）。
--   work_date／target_work_date 是申請當下的快照（排班格之後被 HR 刪改時，
--   申請列仍看得出原本要換哪天；accept 時 RPC 會再核對格子現況）。
--
-- 同意換班走 duty_swap_accept() RPC（單一交易＋FOR UPDATE 鎖列）：
-- 兩人同時認領同一筆開放單、或申請期間 HR 已手動換人，都只會成功一邊，
-- 另一邊拿到明確錯誤碼，不會把排班換成兩人同班／換錯人。
-- 請假檢查（不能換到自己請假日）在 API 層做（要租戶時區判日界），
-- RPC 守的是狀態／歸屬／日期／同日重複輪值這類資料庫內可判的規則。
--
-- 輪播順序影響：換班只改「那一天是誰」，不動產生器的參與者順序；
-- 之後 HR 重新產生排班時，已排的日子預設跳過（既有行為），換過的結果不會被洗掉，
-- 除非 HR 明示 replaceExisting 整段重排。
--
-- 可重跑：CREATE TABLE／INDEX IF NOT EXISTS、trigger DROP 後重建、函式
-- CREATE OR REPLACE。RLS ENABLE 不給 policy（比照 sql/0040 [A]：前端不直接讀，
-- 讀寫皆走 API service_role）。掛 audit_all＋no_hard_delete＋set_updated_at：
-- 換班紀錄是證據，管理員在後台排班頁與稽核紀錄都查得到。
-- 未套用時 API 降級：換班端點回 duty_swap_not_ready（提示待套用本檔），
-- ESS 首頁值日卡與後台排班頁照常顯示，不崩。
BEGIN;

CREATE TABLE IF NOT EXISTS public.duty_swap_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants(id),
  duty_type text NOT NULL CHECK (duty_type IN ('duty', 'reception')),
  mode text NOT NULL CHECK (mode IN ('swap_date', 'ask_person', 'open_claim')),
  roster_id uuid NOT NULL REFERENCES public.duty_rosters(id),
  work_date date NOT NULL,
  requester_emp_id uuid NOT NULL REFERENCES public.employees(id),
  target_roster_id uuid REFERENCES public.duty_rosters(id),
  target_work_date date,
  target_emp_id uuid REFERENCES public.employees(id),
  note text,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'accepted', 'rejected', 'cancelled')),
  accepted_by_emp_id uuid REFERENCES public.employees(id),
  decided_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  -- mode 與 target 欄位必須對得上（API 也擋，這裡是最後防線）。
  CONSTRAINT duty_swap_requests_mode_target_chk CHECK (
    (mode = 'swap_date' AND target_roster_id IS NOT NULL AND target_work_date IS NOT NULL AND target_emp_id IS NULL)
    OR (mode = 'ask_person' AND target_emp_id IS NOT NULL AND target_roster_id IS NULL AND target_work_date IS NULL)
    OR (mode = 'open_claim' AND target_emp_id IS NULL AND target_roster_id IS NULL AND target_work_date IS NULL)
  ),
  CONSTRAINT duty_swap_requests_not_self_chk CHECK (
    target_emp_id IS NULL OR target_emp_id <> requester_emp_id
  ),
  CONSTRAINT duty_swap_requests_target_roster_chk CHECK (
    target_roster_id IS NULL OR target_roster_id <> roster_id
  )
);

-- 同一格排班同時只能有一筆待處理申請（避免兩邊都同意、換兩次）。
CREATE UNIQUE INDEX IF NOT EXISTS duty_swap_requests_pending_roster_uq
  ON public.duty_swap_requests (tenant_id, roster_id)
  WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS duty_swap_requests_tenant_status_idx
  ON public.duty_swap_requests (tenant_id, status, work_date);
CREATE INDEX IF NOT EXISTS duty_swap_requests_requester_idx
  ON public.duty_swap_requests (tenant_id, requester_emp_id, created_at DESC);
CREATE INDEX IF NOT EXISTS duty_swap_requests_target_emp_idx
  ON public.duty_swap_requests (tenant_id, target_emp_id, status);

ALTER TABLE public.duty_swap_requests ENABLE ROW LEVEL SECURITY;

DROP TRIGGER IF EXISTS no_hard_delete ON public.duty_swap_requests;
CREATE TRIGGER no_hard_delete
  BEFORE DELETE ON public.duty_swap_requests
  FOR EACH ROW EXECUTE FUNCTION public.forbid_hard_delete();
DROP TRIGGER IF EXISTS audit_all ON public.duty_swap_requests;
CREATE TRIGGER audit_all
  AFTER INSERT OR UPDATE OR DELETE ON public.duty_swap_requests
  FOR EACH ROW EXECUTE FUNCTION public.audit_row();
DROP TRIGGER IF EXISTS set_updated_at ON public.duty_swap_requests;
CREATE TRIGGER set_updated_at
  BEFORE UPDATE ON public.duty_swap_requests
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

COMMENT ON TABLE public.duty_swap_requests IS
  '值日／總機換班申請（sql/0206）：swap_date 互換日期、ask_person 請同事代班、open_claim 開放認領；同意走 duty_swap_accept() RPC。';

-- ── 同意／認領：單一交易完成「核對＋換格子＋申請結案」 ──────────────────
-- 錯誤以 RAISE EXCEPTION '<code>' 回給 API 對映中文訊息：
--   swap_not_found／swap_not_pending／swap_expired／not_your_turn／
--   roster_changed／already_on_duty_that_day／actor_inactive
CREATE OR REPLACE FUNCTION public.duty_swap_accept(
  p_tenant_id uuid,
  p_swap_id uuid,
  p_actor_emp_id uuid,
  p_today date
) RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_swap public.duty_swap_requests%ROWTYPE;
  v_roster public.duty_rosters%ROWTYPE;
  v_target public.duty_rosters%ROWTYPE;
BEGIN
  SELECT * INTO v_swap
    FROM public.duty_swap_requests
   WHERE id = p_swap_id AND tenant_id = p_tenant_id
   FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'swap_not_found'; END IF;
  IF v_swap.status <> 'pending' THEN RAISE EXCEPTION 'swap_not_pending'; END IF;
  IF v_swap.work_date < p_today THEN RAISE EXCEPTION 'swap_expired'; END IF;
  IF p_actor_emp_id = v_swap.requester_emp_id THEN RAISE EXCEPTION 'not_your_turn'; END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.employees
     WHERE id = p_actor_emp_id AND tenant_id = p_tenant_id AND status = 'active'
  ) THEN RAISE EXCEPTION 'actor_inactive'; END IF;

  -- 我的格子必須還是申請當下那一格（HR 中途換人／刪格就作廢這筆）。
  SELECT * INTO v_roster
    FROM public.duty_rosters
   WHERE id = v_swap.roster_id AND tenant_id = p_tenant_id
   FOR UPDATE;
  IF NOT FOUND
     OR v_roster.employee_id <> v_swap.requester_emp_id
     OR v_roster.duty_type <> v_swap.duty_type
     OR v_roster.work_date <> v_swap.work_date THEN
    RAISE EXCEPTION 'roster_changed';
  END IF;

  IF v_swap.mode = 'ask_person' AND p_actor_emp_id <> v_swap.target_emp_id THEN
    RAISE EXCEPTION 'not_your_turn';
  END IF;

  IF v_swap.mode = 'swap_date' THEN
    SELECT * INTO v_target
      FROM public.duty_rosters
     WHERE id = v_swap.target_roster_id AND tenant_id = p_tenant_id
     FOR UPDATE;
    IF NOT FOUND
       OR v_target.duty_type <> v_swap.duty_type
       OR v_target.work_date <> v_swap.target_work_date
       OR v_target.work_date < p_today
       OR v_target.employee_id = v_swap.requester_emp_id THEN
      RAISE EXCEPTION 'roster_changed';
    END IF;
    -- 只有對方格子的現任主人能同意（申請後格子被換給別人，就換那個人決定）。
    IF p_actor_emp_id <> v_target.employee_id THEN
      RAISE EXCEPTION 'not_your_turn';
    END IF;
    -- 互換後兩人各自在新日期不能已有另一班（值日／總機任一）。
    IF EXISTS (
      SELECT 1 FROM public.duty_rosters
       WHERE tenant_id = p_tenant_id AND employee_id = p_actor_emp_id
         AND work_date = v_swap.work_date AND id <> v_target.id
    ) OR EXISTS (
      SELECT 1 FROM public.duty_rosters
       WHERE tenant_id = p_tenant_id AND employee_id = v_swap.requester_emp_id
         AND work_date = v_swap.target_work_date AND id <> v_roster.id
    ) THEN RAISE EXCEPTION 'already_on_duty_that_day'; END IF;

    UPDATE public.duty_rosters SET employee_id = p_actor_emp_id WHERE id = v_roster.id;
    UPDATE public.duty_rosters SET employee_id = v_swap.requester_emp_id WHERE id = v_target.id;
  ELSE
    -- 代班／認領：接的人那天不能已有另一班。
    IF EXISTS (
      SELECT 1 FROM public.duty_rosters
       WHERE tenant_id = p_tenant_id AND employee_id = p_actor_emp_id
         AND work_date = v_swap.work_date
    ) THEN RAISE EXCEPTION 'already_on_duty_that_day'; END IF;

    UPDATE public.duty_rosters SET employee_id = p_actor_emp_id WHERE id = v_roster.id;
  END IF;

  UPDATE public.duty_swap_requests
     SET status = 'accepted', accepted_by_emp_id = p_actor_emp_id, decided_at = now()
   WHERE id = v_swap.id;

  RETURN jsonb_build_object(
    'id', v_swap.id,
    'mode', v_swap.mode,
    'dutyType', v_swap.duty_type,
    'workDate', v_swap.work_date,
    'targetWorkDate', v_swap.target_work_date,
    'requesterEmpId', v_swap.requester_emp_id,
    'acceptedByEmpId', p_actor_emp_id
  );
END;
$$;

REVOKE ALL ON FUNCTION public.duty_swap_accept(uuid, uuid, uuid, date) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.duty_swap_accept(uuid, uuid, uuid, date) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.duty_swap_accept(uuid, uuid, uuid, date) TO service_role;

COMMIT;
