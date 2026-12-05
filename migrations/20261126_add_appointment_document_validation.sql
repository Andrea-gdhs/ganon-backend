BEGIN;

ALTER TABLE portal_appointment_bookings
  DROP CONSTRAINT IF EXISTS portal_appointment_bookings_status_check;

ALTER TABLE portal_appointment_bookings
  ADD CONSTRAINT portal_appointment_bookings_status_check
  CHECK (
    status IN (
      'reserved',
      'pending_document_validation',
      'pending_document_review',
      'validation_error',
      'confirmed',
      'cancelled',
      'expired',
      'released'
    )
  );

DROP INDEX IF EXISTS portal_appointment_bookings_active_slot_unique;

CREATE UNIQUE INDEX IF NOT EXISTS portal_appointment_bookings_active_slot_unique
  ON portal_appointment_bookings (appointment_date, appointment_time)
  WHERE status IN (
    'reserved',
    'pending_document_validation',
    'pending_document_review',
    'validation_error',
    'confirmed'
  );

ALTER TABLE portal_appointment_bookings
  ADD COLUMN IF NOT EXISTS released_order_numbers TEXT[] NOT NULL DEFAULT '{}'::text[],
  ADD COLUMN IF NOT EXISTS validation_status VARCHAR(64),
  ADD COLUMN IF NOT EXISTS validation_result JSONB,
  ADD COLUMN IF NOT EXISTS validation_error TEXT,
  ADD COLUMN IF NOT EXISTS validated_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS validation_attempt_id UUID;

COMMIT;
