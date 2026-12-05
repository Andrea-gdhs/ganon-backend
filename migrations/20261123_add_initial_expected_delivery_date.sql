ALTER TABLE purchase_orders
  ADD COLUMN IF NOT EXISTS initial_expected_delivery_date DATE;

UPDATE purchase_orders
SET initial_expected_delivery_date = expected_delivery_date
WHERE initial_expected_delivery_date IS NULL
  AND expected_delivery_date IS NOT NULL;
