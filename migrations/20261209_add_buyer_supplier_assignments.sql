BEGIN;

CREATE TABLE IF NOT EXISTS portal_buyer_supplier_assignments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    keycloak_user_id TEXT NOT NULL,
    supplier_id UUID NOT NULL REFERENCES suppliers(id),
    active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (keycloak_user_id, supplier_id)
);

CREATE INDEX IF NOT EXISTS idx_buyer_supplier_assignments_active
ON portal_buyer_supplier_assignments (
    keycloak_user_id,
    supplier_id
)
WHERE active = TRUE;

COMMIT;
