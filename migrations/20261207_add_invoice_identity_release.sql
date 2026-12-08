-- Non-destructive, idempotent migration: preserve invoice identity history when cancelled/released/expired bookings are reused.

ALTER TABLE portal_appointment_invoice_identities
  ADD COLUMN IF NOT EXISTS released_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS released_reason TEXT NULL;

DROP INDEX IF EXISTS portal_appointment_invoice_uuid_unique;
DROP INDEX IF EXISTS portal_appointment_invoice_number_unique;

CREATE UNIQUE INDEX IF NOT EXISTS portal_appointment_invoice_uuid_unique
  ON portal_appointment_invoice_identities (supplier_id, invoice_uuid_normalized)
  WHERE invoice_uuid_normalized IS NOT NULL AND released_at IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS portal_appointment_invoice_number_unique
  ON portal_appointment_invoice_identities (supplier_id, invoice_number_normalized)
  WHERE invoice_number_normalized IS NOT NULL AND released_at IS NULL;
