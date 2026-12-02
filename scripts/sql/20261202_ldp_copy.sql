-- Storage only. Preserve the legacy ai_description text and every existing row.
-- Apply before deploying Prisma clients that select the new columns.
BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '15s';

ALTER TABLE public."Warehouse"
  ADD COLUMN IF NOT EXISTS ldp_copy jsonb;

ALTER TABLE public."StagedWarehouse"
  ADD COLUMN IF NOT EXISTS ldp_copy jsonb;

-- IF NOT EXISTS must not silently accept an incompatible existing definition.
DO $$
DECLARE
  target regclass;
BEGIN
  FOREACH target IN ARRAY ARRAY['public."Warehouse"'::regclass, 'public."StagedWarehouse"'::regclass]
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_attribute
      WHERE attrelid = target AND attname = 'ldp_copy' AND NOT attisdropped
        AND atttypid = 'jsonb'::regtype AND NOT attnotnull AND NOT atthasdef
        AND attgenerated = ''
    ) THEN
      RAISE EXCEPTION 'Expected nullable jsonb without a default for %.ldp_copy', target;
    END IF;
  END LOOP;
END $$;

COMMENT ON COLUMN public."Warehouse".ldp_copy IS
  'Structured LDP copy: {about, location, fit, faqs:[{q,a}], meta, facts_hash, generated_at, prompt_version}. NULL until generated copy passes publication gates. Legacy ai_description is unchanged.';
COMMENT ON COLUMN public."StagedWarehouse".ldp_copy IS
  'Staging storage for structured LDP copy with the same shape as Warehouse.ldp_copy. Submission approval is not a content quality gate.';

COMMIT;
