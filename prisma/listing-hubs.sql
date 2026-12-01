-- Additive migration. Existing editorial records and warehouse tags are untouched.
CREATE TABLE "ListingHub" (
  "path" TEXT PRIMARY KEY,
  "kind" TEXT NOT NULL CHECK ("kind" IN ('STATE', 'CITY', 'MICROMARKET')),
  "name" TEXT NOT NULL,
  "seoTitle" TEXT NOT NULL,
  "h1" TEXT NOT NULL,
  "metaDescription" TEXT NOT NULL,
  "contentLine" TEXT NOT NULL DEFAULT '',
  "faqQuestion" TEXT NOT NULL DEFAULT '',
  "faqAnswer" TEXT NOT NULL DEFAULT '',
  "alternateNames" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  "status" "MicromarketPageStatus" NOT NULL DEFAULT 'DRAFT',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  "deployedAt" TIMESTAMP(3),
  "deployedContent" JSONB,
  CHECK (("faqQuestion" = '') = ("faqAnswer" = ''))
);
CREATE INDEX "ListingHub_status_idx" ON "ListingHub"("status");
ALTER TABLE "ListingHub" ENABLE ROW LEVEL SECURITY;
