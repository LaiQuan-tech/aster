-- 2026-12-27 員工用自己的登入 token 直接讀 payslips，只讀得到已定案的薪資單（本檔 ＝ sql/0190 ＝ migration 0200）。
--
-- 原規則（sql/0007）本人那一支沒有看 status，草稿也讀得到；API 已經不給本人看草稿，這裡讓資料庫一致。
-- HR 那一支不變（同租戶、草稿與已定案都讀得到）。網頁與 worker 都不直接讀這張表，API 用 service role，不受影響。
-- 只換 policy，不動任何資料列。可重跑；還原＝重跑 sql/0007 的 ps_self_or_hr_read 段落（不要重跑整檔：ps_hr_write 已由 sql/0057 收掉）。
BEGIN;
DROP POLICY IF EXISTS ps_self_or_hr_read ON public.payslips;
CREATE POLICY ps_self_or_hr_read ON public.payslips
  FOR SELECT USING (
    tenant_id = public.current_tenant_id()
    AND (
      (
        status = 'finalized'
        AND employee_id IN (
          SELECT id FROM public.employees
          WHERE user_id = auth.uid() AND tenant_id = public.current_tenant_id()
        )
      )
      OR public.is_hr_admin()
    )
  );
COMMIT;
