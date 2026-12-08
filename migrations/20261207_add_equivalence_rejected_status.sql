-- Non-destructive migration: add 'rejected' status and rejection audit columns to supplier_item_code_equivalences.

ALTER TABLE supplier_item_code_equivalences
  ADD COLUMN IF NOT EXISTS rejected_by TEXT NULL,
  ADD COLUMN IF NOT EXISTS rejected_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS rejection_reason TEXT NULL;

DO $$
DECLARE
  constraint_name text;
BEGIN
  SELECT conname INTO constraint_name
  FROM pg_constraint
  WHERE conrelid = 'supplier_item_code_equivalences'::regclass
    AND contype = 'c'
    AND pg_get_constraintdef(oid) LIKE '%status%';
  IF constraint_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE supplier_item_code_equivalences DROP CONSTRAINT %I', constraint_name);
  END IF;
END $$;

ALTER TABLE supplier_item_code_equivalences
  ADD CONSTRAINT supplier_item_code_equivalences_status_check
  CHECK (status IN ('pending', 'approved', 'rejected'));
