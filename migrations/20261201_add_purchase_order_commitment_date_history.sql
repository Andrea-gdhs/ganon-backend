BEGIN;

CREATE TABLE IF NOT EXISTS purchase_order_commitment_date_history (
  id BIGSERIAL PRIMARY KEY,
  purchase_order_id UUID NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE,
  supplier_id UUID NOT NULL REFERENCES suppliers(id),
  po_number VARCHAR(100) NOT NULL,
  previous_date DATE,
  new_date DATE,
  changed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  changed_by VARCHAR(100) NOT NULL DEFAULT 'Integración de órdenes'
);

CREATE INDEX IF NOT EXISTS purchase_order_commitment_date_history_changed_idx
  ON purchase_order_commitment_date_history (changed_at DESC);

CREATE INDEX IF NOT EXISTS purchase_order_commitment_date_history_order_idx
  ON purchase_order_commitment_date_history (purchase_order_id, changed_at DESC);

CREATE OR REPLACE FUNCTION record_purchase_order_commitment_date_change()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.expected_delivery_date IS DISTINCT FROM NEW.expected_delivery_date THEN
    INSERT INTO purchase_order_commitment_date_history
      (purchase_order_id, supplier_id, po_number, previous_date, new_date)
    VALUES
      (NEW.id, NEW.supplier_id, NEW.po_number, OLD.expected_delivery_date, NEW.expected_delivery_date);
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS purchase_order_commitment_date_change_trigger ON purchase_orders;

CREATE TRIGGER purchase_order_commitment_date_change_trigger
AFTER UPDATE OF expected_delivery_date ON purchase_orders
FOR EACH ROW
EXECUTE FUNCTION record_purchase_order_commitment_date_change();

COMMIT;
