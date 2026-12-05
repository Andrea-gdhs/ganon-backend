BEGIN;

ALTER TABLE suppliers
  ADD COLUMN IF NOT EXISTS rfc VARCHAR(13);

CREATE TABLE IF NOT EXISTS supplier_item_code_equivalences (
  id UUID PRIMARY KEY,
  supplier_id UUID NOT NULL REFERENCES suppliers(id) ON DELETE RESTRICT,
  supplier_item_code TEXT NOT NULL,
  supplier_item_code_normalized TEXT NOT NULL,
  ganon_item_code TEXT NOT NULL,
  ganon_item_code_normalized TEXT NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved')),
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  approved_by TEXT,
  approved_at TIMESTAMPTZ,
  CHECK (
    (status = 'pending' AND approved_by IS NULL AND approved_at IS NULL)
    OR
    (status = 'approved' AND approved_by IS NOT NULL AND approved_at IS NOT NULL)
  ),
  UNIQUE (supplier_id, supplier_item_code_normalized, ganon_item_code_normalized)
);

CREATE INDEX IF NOT EXISTS supplier_item_code_equivalences_supplier_status_idx
  ON supplier_item_code_equivalences (supplier_id, status);

CREATE TABLE IF NOT EXISTS portal_appointment_invoice_identities (
  id UUID PRIMARY KEY,
  supplier_id UUID NOT NULL REFERENCES suppliers(id) ON DELETE RESTRICT,
  booking_id UUID NOT NULL REFERENCES portal_appointment_bookings(id) ON DELETE RESTRICT,
  invoice_uuid_normalized TEXT,
  invoice_number_normalized TEXT,
  status VARCHAR(24) NOT NULL
    CHECK (status IN ('validated', 'review_required')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (
    invoice_uuid_normalized IS NOT NULL
    OR invoice_number_normalized IS NOT NULL
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS portal_appointment_invoice_uuid_unique
  ON portal_appointment_invoice_identities (supplier_id, invoice_uuid_normalized)
  WHERE invoice_uuid_normalized IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS portal_appointment_invoice_number_unique
  ON portal_appointment_invoice_identities (supplier_id, invoice_number_normalized)
  WHERE invoice_number_normalized IS NOT NULL;

COMMIT;
