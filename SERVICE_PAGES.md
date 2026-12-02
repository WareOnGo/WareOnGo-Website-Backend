# Service pages

The CMS owns drafts and approved revisions for 23 fixed page URLs, grouped as
Who We Serve (5), Industries (9), and Services (9). Their slugs live in
`services/serviceCatalog.js` and mirror the CMS/website catalogue. The four
original service URLs remain unchanged.

`GET /service-pages` returns `{ "data": [...] }` containing only approved
revisions with written paragraph, list or table content. `GET
/service-pages/:slug` returns one such revision or HTTP 404. Both responses use
`Cache-Control: no-store`; neither exposes private drafts, deploy snapshots or
unknown fields. Public editorial fields now include the blog-compatible author,
thumbnail, related blogs, publication/update dates and sort order, alongside
the existing metadata, summary, blocks and FAQs. Missing optional fields in old
revisions receive defaults. An empty collection is valid. Database failures return HTTP 500,
so a website build cannot mistake an outage for content removal.

The original `scripts/sql/20260913_service_pages.sql` creates the private
`ServicePage` table. Apply `scripts/sql/20261202_service_navigation.sql` before
deploying the expanded CMS. This rerunnable migration expands the slug
constraint without replacing rows, changing RLS or inserting placeholder copy.
Deploy backend, CMS and website in that order.

The service-navigation migration was applied and verified on 2 December 2026.
The validated constraint accepts all 23 catalogue slugs. The table still had
zero rows afterwards; content, row-level security and grants were unchanged.

The website validates this endpoint during each build. Its Services control,
desktop and mobile menus and index are enabled only when every one of the 23
approved pages is complete. Drafts never contribute to readiness. A removal
hides navigation after the next successful build; an API failure stops the build
and preserves the previous deployment.
The CMS collection-level **Publish Service Pages** toggle approves all 23 valid
drafts atomically and requests that deployment immediately. Turning it off
clears every approval in a transaction and deploys removal. No new backend
endpoint, publication column or environment variable is needed.

`npm run test:services` tests response privacy, empty content, missing routes
and database failures. The integrated CMS evaluation also tested these actual
routes against an isolated PostgreSQL database through save, publish, private
edit, removal and republication.
