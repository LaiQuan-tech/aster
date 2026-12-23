-- 2026-12-24 廠商多銀行帳號（本檔 ＝ sql/0117；接 0126 ＝ sql/0116）。
--
-- 2026-12-10 會議：同一廠商可有多個收款帳號，放款單從已確認的帳號下拉選擇。
-- 1. vendor_bank_accounts：主要帳戶「以外」的帳號。vendors 上那組仍是主要帳戶，由程式相容讀取，本檔不搬資料。
--    四個帳戶欄位在覆核核准前是空的（要登錄的值在 vendor_bank_change_requests.new_*），核准後才寫入並記確認時間與確認人。
-- 2. vendor_bank_change_requests.vendor_bank_account_id：NULL＝主要帳戶（既有行為）；有值＝該額外帳號的登錄／變更。
--    「同一廠商同時只能一筆待覆核」的唯一索引不變。
-- 3. disbursements.vendor_bank_account_id／vendor_bank_account_label：放款單選了哪個帳號與當時的標籤；
--    帳號、戶名、銀行仍照既有快照欄位存。NULL＝主要帳戶。
-- 4. decide_vendor_bank_change：加上額外帳號的分支，既有檢查（覆核者、不得自核、未匯款放款單、舊值比對、稽核）全部保留。
--
-- 只由 API（service role）存取：RLS 開、不給 policy。純 DDL、可重跑，不動任何既有資料列。
-- 前提：已套 0103～0106（sql/0093～0096）。

CREATE TABLE IF NOT EXISTS public.vendor_bank_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants(id),
  vendor_id uuid NOT NULL REFERENCES public.vendors(id),
  label text NOT NULL,
  bank_code text,
  bank_name text,
  bank_account text,
  account_holder text,
  is_default boolean NOT NULL DEFAULT false,
  disabled_at timestamptz,
  bank_changed_at timestamptz,
  bank_verified_at timestamptz,
  bank_verified_by uuid REFERENCES public.employees(id),
  created_by_emp_id uuid REFERENCES public.employees(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
DO $$ BEGIN
  ALTER TABLE public.vendor_bank_accounts ADD CONSTRAINT vendor_bank_accounts_label_chk
    CHECK (char_length(btrim(label)) BETWEEN 1 AND 40);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
-- 預設帳號只能是已確認、未停用的帳號。
DO $$ BEGIN
  ALTER TABLE public.vendor_bank_accounts ADD CONSTRAINT vendor_bank_accounts_default_chk
    CHECK (NOT is_default OR (bank_verified_at IS NOT NULL AND disabled_at IS NULL));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
CREATE INDEX IF NOT EXISTS vendor_bank_accounts_tenant_vendor_idx
  ON public.vendor_bank_accounts (tenant_id, vendor_id);
CREATE UNIQUE INDEX IF NOT EXISTS vendor_bank_accounts_one_default_uq
  ON public.vendor_bank_accounts (tenant_id, vendor_id) WHERE is_default;

ALTER TABLE public.vendor_bank_accounts ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
  REVOKE ALL ON TABLE public.vendor_bank_accounts FROM anon, authenticated;
EXCEPTION WHEN undefined_object THEN NULL; END $$;
DO $$ BEGIN
  GRANT ALL ON TABLE public.vendor_bank_accounts TO service_role;
EXCEPTION WHEN undefined_object THEN NULL; END $$;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public' AND p.proname = 'audit_row') THEN
    EXECUTE 'DROP TRIGGER IF EXISTS audit_all ON public.vendor_bank_accounts';
    EXECUTE 'CREATE TRIGGER audit_all AFTER INSERT OR UPDATE OR DELETE ON public.vendor_bank_accounts FOR EACH ROW EXECUTE FUNCTION public.audit_row()';
  END IF;
END $$;

ALTER TABLE public.disbursements ADD COLUMN IF NOT EXISTS vendor_bank_account_id uuid REFERENCES public.vendor_bank_accounts(id);
ALTER TABLE public.disbursements ADD COLUMN IF NOT EXISTS vendor_bank_account_label text;

CREATE OR REPLACE FUNCTION public.decide_vendor_bank_change(
  p_tenant_id uuid,
  p_request_id uuid,
  p_actor_emp_id uuid,
  p_action text,
  p_note text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  r public.vendor_bank_change_requests%ROWTYPE;
  v public.vendors%ROWTYPE;
  a public.vendor_bank_accounts%ROWTYPE;
  v_account_id uuid;
  v_now timestamptz := now();
  v_status text;
  v_note text := nullif(btrim(coalesce(p_note, '')), '');
BEGIN
  IF p_action NOT IN ('approve', 'reject', 'cancel') THEN
    RAISE EXCEPTION 'invalid_action' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO r FROM public.vendor_bank_change_requests
   WHERE id = p_request_id AND tenant_id = p_tenant_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'vendor_bank_change_not_found' USING ERRCODE = 'P0002';
  END IF;
  IF r.status <> 'pending' THEN
    RAISE EXCEPTION 'vendor_bank_change_not_pending' USING ERRCODE = '55000';
  END IF;

  -- 0127：NULL＝主要帳戶（vendors 上那組）；有值＝vendor_bank_accounts 的額外帳號。
  v_account_id := (to_jsonb(r) ->> 'vendor_bank_account_id')::uuid;

  -- 驗收 S1：核准／退回只限在職的設定老闆（tenants.features.approval.fallbackApproverEmpId）或 platform_admin；HR 不行。
  IF p_action IN ('approve', 'reject') AND NOT EXISTS (
    SELECT 1 FROM public.employees e
     WHERE e.id = p_actor_emp_id AND e.tenant_id = p_tenant_id AND coalesce(e.status, 'active') = 'active'
       AND (e.role = 'platform_admin'
            OR lower(e.id::text) = lower(coalesce((SELECT t.features -> 'approval' ->> 'fallbackApproverEmpId' FROM public.tenants t WHERE t.id = p_tenant_id), '')))
  ) THEN
    RAISE EXCEPTION 'not_bank_change_reviewer' USING ERRCODE = '42501';
  END IF;

  IF p_action = 'approve' THEN
    IF p_actor_emp_id IS NULL OR (r.requested_by_emp_id IS NOT NULL AND r.requested_by_emp_id = p_actor_emp_id) THEN
      RAISE EXCEPTION 'vendor_bank_change_self_review' USING ERRCODE = '42501';
    END IF;
    SELECT * INTO v FROM public.vendors
     WHERE id = r.vendor_id AND tenant_id = p_tenant_id AND deleted_at IS NULL
     FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'vendor_not_found' USING ERRCODE = 'P0002';
    END IF;
    -- 送簽中／已核准的放款單仍硬擋（草稿不擋：送審時既有防線會要求重新帶入名冊帳戶）。
    IF EXISTS (
      SELECT 1 FROM public.disbursements
       WHERE tenant_id = p_tenant_id AND vendor_id = r.vendor_id AND status IN ('pending_approval', 'approved')
         -- 0127：變更額外帳號只影響指定該帳號的放款單；主要帳戶維持原規則（這家廠商所有的單）。
         AND (v_account_id IS NULL OR vendor_bank_account_id = v_account_id)
    ) THEN
      RAISE EXCEPTION 'vendor_has_open_disbursements' USING ERRCODE = '55000';
    END IF;
    IF v_account_id IS NOT NULL THEN
      SELECT * INTO a FROM public.vendor_bank_accounts
       WHERE id = v_account_id AND tenant_id = p_tenant_id AND vendor_id = r.vendor_id AND disabled_at IS NULL
       FOR UPDATE;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'vendor_bank_account_not_found' USING ERRCODE = 'P0002';
      END IF;
      -- 樂觀檢查同主要帳戶：未確認過的帳號四欄是空的，舊值也是空的。
      IF a.bank_code IS DISTINCT FROM r.old_bank_code
         OR a.bank_name IS DISTINCT FROM r.old_bank_name
         OR a.bank_account IS DISTINCT FROM r.old_bank_account
         OR a.account_holder IS DISTINCT FROM r.old_account_holder THEN
        RAISE EXCEPTION 'vendor_bank_change_stale' USING ERRCODE = '40001';
      END IF;
      UPDATE public.vendor_bank_accounts
         SET bank_code = r.new_bank_code,
             bank_name = r.new_bank_name,
             bank_account = r.new_bank_account,
             account_holder = r.new_account_holder,
             bank_changed_at = v_now,
             bank_verified_at = v_now,
             bank_verified_by = p_actor_emp_id,
             updated_at = v_now
       WHERE id = a.id AND tenant_id = p_tenant_id;
    ELSE
      -- 樂觀檢查：申請之後名冊帳戶被別的途徑改過 → stale（請重新申請）。
      IF v.bank_code IS DISTINCT FROM r.old_bank_code
         OR v.bank_name IS DISTINCT FROM r.old_bank_name
         OR v.bank_account IS DISTINCT FROM r.old_bank_account
         OR v.account_holder IS DISTINCT FROM r.old_account_holder THEN
        RAISE EXCEPTION 'vendor_bank_change_stale' USING ERRCODE = '40001';
      END IF;
      UPDATE public.vendors
         SET bank_code = r.new_bank_code,
             bank_name = r.new_bank_name,
             bank_account = r.new_bank_account,
             account_holder = r.new_account_holder,
             bank_changed_at = v_now,
             bank_verified_at = v_now,
             bank_verified_by = p_actor_emp_id,
             updated_at = v_now
       WHERE id = v.id AND tenant_id = p_tenant_id;
    END IF;
    v_status := 'approved';
  ELSIF p_action = 'reject' THEN
    v_status := 'rejected';
  ELSE
    v_status := 'cancelled';
  END IF;

  -- 0127：新增的額外帳號被退回／取消（從未確認過）→ 停用，不留在待確認。
  IF v_status <> 'approved' AND v_account_id IS NOT NULL THEN
    UPDATE public.vendor_bank_accounts
       SET disabled_at = v_now, is_default = false, updated_at = v_now
     WHERE id = v_account_id AND tenant_id = p_tenant_id AND bank_verified_at IS NULL AND disabled_at IS NULL;
  END IF;

  UPDATE public.vendor_bank_change_requests
     SET status = v_status,
         decided_by_emp_id = p_actor_emp_id,
         decided_at = v_now,
         decision_note = v_note,
         updated_at = v_now
   WHERE id = r.id;

  INSERT INTO public.audit_logs (tenant_id, table_name, record_id, action, old_row, new_row, db_user, actor_emp_id, context)
  VALUES (
    p_tenant_id, 'vendor_bank_change_requests', r.id, 'UPDATE',
    jsonb_build_object(
      'status', r.status, 'vendor_id', r.vendor_id, 'vendor_bank_account_id', v_account_id, 'requested_by_emp_id', r.requested_by_emp_id, 'reason', r.reason,
      'bank_code', r.old_bank_code, 'bank_name', r.old_bank_name, 'bank_account', r.old_bank_account, 'account_holder', r.old_account_holder
    ),
    jsonb_build_object(
      'status', v_status, 'vendor_id', r.vendor_id, 'vendor_bank_account_id', v_account_id, 'decided_by_emp_id', p_actor_emp_id, 'decision_note', v_note,
      'bank_code', r.new_bank_code, 'bank_name', r.new_bank_name, 'bank_account', r.new_bank_account, 'account_holder', r.new_account_holder,
      'applied', v_status = 'approved'
    ),
    current_user, p_actor_emp_id,
    'decide_vendor_bank_change 廠商收款帳戶變更覆核（' || p_action || '）'
  );

  RETURN jsonb_build_object('id', r.id, 'vendor_id', r.vendor_id, 'status', v_status, 'decided_at', v_now);
END;
$$;

REVOKE ALL ON FUNCTION public.decide_vendor_bank_change(uuid, uuid, uuid, text, text) FROM PUBLIC;
DO $$ BEGIN
  REVOKE ALL ON FUNCTION public.decide_vendor_bank_change(uuid, uuid, uuid, text, text) FROM anon, authenticated;
EXCEPTION WHEN undefined_object THEN NULL; END $$;
DO $$ BEGIN
  GRANT EXECUTE ON FUNCTION public.decide_vendor_bank_change(uuid, uuid, uuid, text, text) TO service_role;
EXCEPTION WHEN undefined_object THEN NULL; END $$;

-- 放在函式之後：API 以這個欄位判斷能不能送額外帳號的申請，欄位出現時新版函式一定已經在了
-- （舊版函式會把申請套到主要帳戶）。
ALTER TABLE public.vendor_bank_change_requests ADD COLUMN IF NOT EXISTS vendor_bank_account_id uuid REFERENCES public.vendor_bank_accounts(id);
