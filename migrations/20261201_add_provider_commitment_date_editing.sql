BEGIN;

ALTER TABLE purchase_orders
  ADD COLUMN IF NOT EXISTS supplier_commitment_date_override DATE;

CREATE OR REPLACE FUNCTION record_purchase_order_commitment_date_change()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  actor_name VARCHAR(100);
BEGIN
  actor_name := NULLIF(current_setting('app.commitment_changed_by', true), '');
  IF OLD.expected_delivery_date IS DISTINCT FROM NEW.expected_delivery_date THEN
    INSERT INTO purchase_order_commitment_date_history
      (purchase_order_id, supplier_id, po_number, previous_date, new_date, changed_by)
    VALUES (
      NEW.id,
      NEW.supplier_id,
      NEW.po_number,
      OLD.expected_delivery_date,
      NEW.expected_delivery_date,
      COALESCE(actor_name, 'Integración de órdenes')
    );
  END IF;
  RETURN NEW;
END;
$$;

CREATE TABLE IF NOT EXISTS purchase_order_commitment_date_notifications (
  id UUID PRIMARY KEY,
  history_id BIGINT NOT NULL REFERENCES purchase_order_commitment_date_history(id) ON DELETE CASCADE,
  supplier_id UUID NOT NULL REFERENCES suppliers(id),
  po_number VARCHAR(100) NOT NULL,
  recipient_role VARCHAR(16) NOT NULL CHECK (recipient_role IN ('admin', 'buyer', 'cedis')),
  title VARCHAR(255) NOT NULL,
  message TEXT NOT NULL,
  read_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (history_id, recipient_role)
);

CREATE INDEX IF NOT EXISTS purchase_order_commitment_date_notifications_recipient_created_idx
  ON purchase_order_commitment_date_notifications (recipient_role, created_at DESC);

COMMIT;
