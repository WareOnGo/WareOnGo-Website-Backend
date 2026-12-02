-- Per-warehouse search indexing switch for the public listing detail page (LDP).
-- New and existing rows default to indexed; false keeps the page live but emits
-- robots noindex and drops it from the sitemap. Apply before deploying code that
-- selects the column.
BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '15s';

-- Constant default: metadata-only on PostgreSQL 11+, no table rewrite.
ALTER TABLE public."Warehouse"
  ADD COLUMN IF NOT EXISTS indexed boolean NOT NULL DEFAULT true;

-- IF NOT EXISTS must not silently accept an incompatible existing definition.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = 'public."Warehouse"'::regclass AND attname = 'indexed' AND NOT attisdropped
      AND atttypid = 'boolean'::regtype AND attnotnull AND atthasdef AND attgenerated = ''
      AND pg_get_expr((SELECT adbin FROM pg_attrdef WHERE adrelid = attrelid AND adnum = attnum), attrelid) = 'true'
  ) THEN
    RAISE EXCEPTION 'Expected Warehouse.indexed boolean NOT NULL DEFAULT true';
  END IF;
END $$;

COMMENT ON COLUMN public."Warehouse".indexed IS
  'Search indexing for the public warehouse page. false: page stays live with robots noindex,follow and is left out of the sitemap. Defaults to true for new warehouses.';

COMMIT;
