ALTER TABLE public.purchase_orders
  ADD COLUMN IF NOT EXISTS status_source VARCHAR(40);
