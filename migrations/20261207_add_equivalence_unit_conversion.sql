-- Additive migration: unit conversion metadata on supplier_item_code_equivalences
-- Safe, non-destructive: existing rows remain valid with NULL conversion fields.

ALTER TABLE supplier_item_code_equivalences
  ADD COLUMN IF NOT EXISTS supplier_unit VARCHAR(64) NULL,
  ADD COLUMN IF NOT EXISTS ganon_unit VARCHAR(64) NULL,
  ADD COLUMN IF NOT EXISTS unit_conversion_factor NUMERIC(18, 6) NULL;
