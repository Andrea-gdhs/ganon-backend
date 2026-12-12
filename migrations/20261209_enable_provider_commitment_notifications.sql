BEGIN;

ALTER TABLE public.purchase_order_commitment_date_notifications
DROP CONSTRAINT purchase_order_commitment_date_notificatio_recipient_role_check;

ALTER TABLE public.purchase_order_commitment_date_notifications
ADD CONSTRAINT purchase_order_commitment_date_notificatio_recipient_role_check
CHECK (
    recipient_role IN ('admin', 'buyer', 'cedis', 'provider')
);

COMMIT;
