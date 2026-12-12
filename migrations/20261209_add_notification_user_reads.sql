BEGIN;

CREATE TABLE IF NOT EXISTS portal_notification_user_reads (
    notification_source TEXT NOT NULL
        CHECK (notification_source IN ('appointment', 'commitment')),
    notification_id UUID NOT NULL,
    keycloak_user_id TEXT NOT NULL,
    read_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (
        notification_source,
        notification_id,
        keycloak_user_id
    )
);

CREATE INDEX IF NOT EXISTS idx_notification_user_reads_subject
ON portal_notification_user_reads (keycloak_user_id);

COMMIT;
