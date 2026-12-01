-- Additive: Access and Connectivity content on micromarket overview pages.
-- Nullable columns only; existing rows and readers are unaffected.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE "MicromarketPage"
  ADD COLUMN IF NOT EXISTS "accessHeading" TEXT,
  ADD COLUMN IF NOT EXISTS "accessProse" TEXT,
  ADD COLUMN IF NOT EXISTS "accessRows" JSONB,
  ADD COLUMN IF NOT EXISTS "accessCaption" TEXT;
COMMIT;
