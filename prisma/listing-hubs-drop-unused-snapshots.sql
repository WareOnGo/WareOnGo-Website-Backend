-- Follow-up to the already-staged listing-hubs.sql. Apply during the approved rollout.
-- Headers need no deployment snapshots; the CMS shows whether they are included in builds.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
LOCK TABLE "ListingHub" IN ACCESS EXCLUSIVE MODE;
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM "ListingHub" h
    WHERE to_jsonb(h)->>'deployedContent' IS NOT NULL OR to_jsonb(h)->>'deployedAt' IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'ListingHub contains deployment snapshots; review them before removing the columns';
  END IF;
END; $$;
ALTER TABLE "ListingHub" DROP COLUMN IF EXISTS "deployedContent", DROP COLUMN IF EXISTS "deployedAt";
COMMIT;
