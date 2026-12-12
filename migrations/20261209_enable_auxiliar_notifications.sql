BEGIN;

ALTER TABLE public.portal_appointment_notifications
DROP CONSTRAINT portal_appointment_notifications_recipient_role_check;

ALTER TABLE public.portal_appointment_notifications
ADD CONSTRAINT portal_appointment_notifications_recipient_role_check
CHECK (
    recipient_role IN (
        'admin',
        'buyer',
        'cedis',
        'provider',
        'auxiliar'
    )
);

COMMIT;
