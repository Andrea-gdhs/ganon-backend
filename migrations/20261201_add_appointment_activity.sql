BEGIN;

CREATE TABLE IF NOT EXISTS portal_appointment_activity (
  id UUID PRIMARY KEY,
  booking_id UUID NOT NULL REFERENCES portal_appointment_bookings(id) ON DELETE CASCADE,
  supplier_id UUID NOT NULL REFERENCES suppliers(id),
  action VARCHAR(32) NOT NULL CHECK (action IN ('confirmed', 'rescheduled', 'reschedule_rejected', 'cancelled')),
  actor_role VARCHAR(16) NOT NULL,
  actor_name VARCHAR(255) NOT NULL,
  previous_date DATE,
  previous_time TIME,
  new_date DATE,
  new_time TIME,
  reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS portal_appointment_activity_supplier_created_idx
  ON portal_appointment_activity (supplier_id, created_at DESC);

CREATE INDEX IF NOT EXISTS portal_appointment_activity_booking_created_idx
  ON portal_appointment_activity (booking_id, created_at DESC);

INSERT INTO portal_appointment_activity
  (id, booking_id, supplier_id, action, actor_role, actor_name,
   previous_date, previous_time, new_date, new_time, created_at)
SELECT md5(b.id::text || ':confirmed')::uuid, b.id, b.supplier_id,
       'confirmed', 'system', 'Registro histórico previo',
       NULL, NULL, b.appointment_date, b.appointment_time,
       COALESCE(b.confirmed_at, b.created_at)
FROM portal_appointment_bookings b
WHERE b.status IN ('confirmed', 'cancelled')
  AND NOT EXISTS (
    SELECT 1 FROM portal_appointment_activity a
    WHERE a.booking_id = b.id AND a.action = 'confirmed'
  );

INSERT INTO portal_appointment_activity
  (id, booking_id, supplier_id, action, actor_role, actor_name,
   previous_date, previous_time, created_at)
SELECT md5(b.id::text || ':cancelled')::uuid, b.id, b.supplier_id,
       'cancelled', 'system', 'Registro histórico previo',
       b.appointment_date, b.appointment_time, COALESCE(b.cancelled_at, b.updated_at)
FROM portal_appointment_bookings b
WHERE b.status = 'cancelled'
  AND NOT EXISTS (
    SELECT 1 FROM portal_appointment_activity a
    WHERE a.booking_id = b.id AND a.action = 'cancelled'
  );

CREATE TABLE IF NOT EXISTS portal_appointment_notifications (
  id UUID PRIMARY KEY,
  activity_id UUID NOT NULL REFERENCES portal_appointment_activity(id) ON DELETE CASCADE,
  recipient_role VARCHAR(16) NOT NULL CHECK (recipient_role IN ('admin', 'buyer', 'cedis')),
  title VARCHAR(255) NOT NULL,
  message TEXT NOT NULL,
  read_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (activity_id, recipient_role)
);

CREATE INDEX IF NOT EXISTS portal_appointment_notifications_recipient_created_idx
  ON portal_appointment_notifications (recipient_role, created_at DESC);

COMMIT;
