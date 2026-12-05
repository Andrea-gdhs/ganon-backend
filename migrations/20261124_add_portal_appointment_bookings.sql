CREATE TABLE IF NOT EXISTS portal_appointment_bookings (
  id UUID PRIMARY KEY,
  supplier_id UUID NOT NULL REFERENCES suppliers(id),
  order_numbers TEXT[] NOT NULL,
  appointment_date DATE NOT NULL,
  appointment_time TIME NOT NULL,
  status VARCHAR NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  confirmed_at TIMESTAMPTZ,
  cancelled_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE portal_appointment_bookings
  DROP CONSTRAINT IF EXISTS portal_appointment_bookings_status_check;

ALTER TABLE portal_appointment_bookings
  ADD CONSTRAINT portal_appointment_bookings_status_check
  CHECK (status IN ('reserved', 'confirmed', 'cancelled', 'expired', 'released'));

CREATE UNIQUE INDEX IF NOT EXISTS portal_appointment_bookings_active_slot_unique
  ON portal_appointment_bookings (appointment_date, appointment_time)
  WHERE status IN ('reserved', 'confirmed');

CREATE INDEX IF NOT EXISTS portal_appointment_bookings_supplier_date_idx
  ON portal_appointment_bookings (supplier_id, appointment_date);

CREATE TABLE IF NOT EXISTS portal_appointment_documents (
  id UUID PRIMARY KEY,
  booking_id UUID NOT NULL REFERENCES portal_appointment_bookings(id) ON DELETE CASCADE,
  supplier_id UUID NOT NULL REFERENCES suppliers(id),
  file_name VARCHAR(255) NOT NULL,
  mime_type VARCHAR(100) NOT NULL,
  file_size BIGINT NOT NULL CHECK (file_size > 0),
  file_path TEXT NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS portal_appointment_documents_booking_idx
  ON portal_appointment_documents (booking_id, created_at);

CREATE TABLE IF NOT EXISTS portal_appointment_receipts (
  id UUID PRIMARY KEY,
  booking_id UUID NOT NULL REFERENCES portal_appointment_bookings(id) ON DELETE CASCADE,
  supplier_id UUID NOT NULL REFERENCES suppliers(id),
  order_number TEXT NOT NULL,
  receipt_code VARCHAR(255) NOT NULL,
  status VARCHAR(100) NOT NULL,
  receipt_data JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (booking_id, order_number)
);

CREATE INDEX IF NOT EXISTS portal_appointment_receipts_supplier_idx
  ON portal_appointment_receipts (supplier_id, order_number);
