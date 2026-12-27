ALTER TABLE repositories ALTER COLUMN code_delivery_tracking SET DEFAULT true;

UPDATE repositories
SET code_delivery_tracking = true, updated_at = now()
WHERE code_delivery_tracking = false
  AND code_delivery_tracking_since IS NULL;
