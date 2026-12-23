-- Dedicated website build tables. Run transactionally; never prisma db push.
CREATE TABLE public.wog_website_build_generations (
  id uuid PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now(),
  ready_at timestamptz,
  manifest jsonb NOT NULL CHECK (jsonb_typeof(manifest) = 'object')
);
-- statement
CREATE TABLE public.wog_website_build_documents (
  generation_id uuid NOT NULL REFERENCES public.wog_website_build_generations(id) ON DELETE CASCADE,
  key text NOT NULL,
  payload jsonb NOT NULL,
  PRIMARY KEY (generation_id, key)
);
-- statement
ALTER TABLE public.wog_website_build_generations ENABLE ROW LEVEL SECURITY;
-- statement
ALTER TABLE public.wog_website_build_documents ENABLE ROW LEVEL SECURITY;
-- statement
REVOKE ALL ON public.wog_website_build_generations, public.wog_website_build_documents FROM PUBLIC;
-- statement
DO $$ DECLARE role_name text; BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      EXECUTE format('REVOKE ALL ON public.wog_website_build_generations, public.wog_website_build_documents FROM %I', role_name);
    END IF;
  END LOOP;
END $$;
