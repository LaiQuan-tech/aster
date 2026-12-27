-- 2026-12-27：支出/補貼申請的專案歸屬＋公務車申請連動（業主紙本支出明細有「專案名稱」欄，
-- 油資/停車費要能與公務車申請 double check）。可重跑；API 在未套用時只在有帶欄位時寫入。
ALTER TABLE public.expense_claims ADD COLUMN IF NOT EXISTS project_id uuid REFERENCES public.projects(id);
ALTER TABLE public.expense_claims ADD COLUMN IF NOT EXISTS vehicle_booking_id uuid REFERENCES public.vehicle_bookings(id);
CREATE INDEX IF NOT EXISTS expense_claims_project_idx ON public.expense_claims (tenant_id, project_id, period);
CREATE INDEX IF NOT EXISTS expense_claims_vehicle_booking_idx ON public.expense_claims (tenant_id, vehicle_booking_id);
