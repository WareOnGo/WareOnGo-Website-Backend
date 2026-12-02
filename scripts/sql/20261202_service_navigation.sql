-- Extend the existing private service-page slots. Preserve drafts, approved
-- revisions and all four existing URLs. Empty slots are provided by the CMS;
-- no placeholder copy or public content is inserted.
-- Run after 20260913_service_pages.sql. Safe to rerun.
BEGIN;
ALTER TABLE "ServicePage" DROP CONSTRAINT IF EXISTS "ServicePage_slug_check";
ALTER TABLE "ServicePage" ADD CONSTRAINT "ServicePage_slug_check" CHECK ("slug" IN (
  'manufacturing-industrial',
  'retail-d2c-brands',
  'startups-msmes',
  '3pl-providers',
  'owners',
  'e-commerce',
  'quick-commerce',
  'automotive',
  'aviation',
  'electronics-appliances',
  'construction-materials',
  'renewable-energy',
  'pharmaceutical',
  'fmcg',
  'warehouse-search',
  'build-to-suit',
  'on-demand-warehousing',
  'industrial-commercial-land',
  'find-3pl-partner',
  'lease-negotiation',
  'buy-and-sale',
  'project-management',
  'compliance-procurement'
));
COMMIT;
