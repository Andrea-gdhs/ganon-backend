BEGIN;

ALTER TABLE portal_notification_user_reads
DROP CONSTRAINT portal_notification_user_reads_notification_source_check;

ALTER TABLE portal_notification_user_reads
ADD CONSTRAINT portal_notification_user_reads_notification_source_check
CHECK (
    notification_source IN (
        'appointment',
        'commitment',
        'general'
    )
);

COMMIT;
