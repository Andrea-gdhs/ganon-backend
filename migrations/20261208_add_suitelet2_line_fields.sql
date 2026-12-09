-- Non-destructive additive migration for Suitelet 2 complete PO & line synchronization.

ALTER TABLE purchase_orders
  ADD COLUMN IF NOT EXISTS netsuite_general_status TEXT NULL,
  ADD COLUMN IF NOT EXISTS currency VARCHAR(16) NULL;

ALTER TABLE purchase_order_lines
  ADD COLUMN IF NOT EXISTS netsuite_line_id VARCHAR(128) NULL,
  ADD COLUMN IF NOT EXISTS is_closed BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS netsuite_quantity_pending NUMERIC(18, 6) NULL,
  ADD COLUMN IF NOT EXISTS line_status VARCHAR(64) NULL,
  ADD COLUMN IF NOT EXISTS sync_source VARCHAR(64) NULL,
  ADD COLUMN IF NOT EXISTS pending_discrepancy_note TEXT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_purchase_order_lines_po_netsuite_line_id
  ON purchase_order_lines (purchase_order_id, netsuite_line_id)
  WHERE netsuite_line_id IS NOT NULL;
