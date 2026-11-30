# WareOnGo Backend API Documentation

## Base URL
```
Production: https://your-domain.com
Development: http://localhost:3000
```

## Authentication

### Google OAuth Login
**POST** `/api/auth/google-login`

Authenticate users using Google OAuth tokens.

**Request Body:**
```json
{
  "token": "google_id_token_here"
}
```

**Response (200):**
```json
{
  "token": "jwt_token_here",
  "user": {
    "googleId": "google_user_id",
    "email": "user@example.com",
    "name": "User Name",
    "role": "user"
  }
}
```

**Role Assignment:**
- Users with `@wareongo.com` email domain receive `admin` role
- All other users receive `user` role

**Rate Limiting:**
- 10 requests per 15 minutes per IP address

**Error Responses:**
- `400` - Missing or invalid token
- `401` - Token verification failed
- `429` - Rate limit exceeded

## Warehouses

### List Warehouses
**GET** `/warehouses`

Retrieve paginated list of warehouses with filtering and caching.

**Query Parameters:**

| Parameter | Type | Description | Example |
|-----------|------|-------------|---------|
| `page` | integer | Page number (default: 1) | `?page=2` |
| `pageSize` | integer | Items per page (default: 10) | `?pageSize=20` |
| `sort` | string | `images` (default) puts photo buckets first; `id` is stable descending ID order for catalogue walks | `?sort=id` |
| `city` | string | Filter by city | `?city=Mumbai` |
| `state` | string | Filter by state | `?state=Maharashtra` |
| `locationMatch` | string | `exact` matches complete city/state names; default `partial` preserves existing matching | `?city=Bengaluru&locationMatch=exact` |
| `micromarket` | string | Locality slug; requires `city` and enables exact geographic matching | `?city=Bengaluru&micromarket=hoskote` |
| `warehouseType` | string | Filter by warehouse type | `?warehouseType=Cold Storage` |
| `zone` | string | Filter by zone | `?zone=Industrial` |
| `contactPerson` | string | Filter by contact person | `?contactPerson=John` |
| `compliances` | string | Filter by compliances | `?compliances=ISO` |
| `address` | string | Filter by address (partial match) | `?address=Andheri` |
| `minBudget` | number | Minimum rate per sqft | `?minBudget=50` |
| `maxBudget` | number | Maximum rate per sqft | `?maxBudget=200` |
| `minClearHeight` | number | Minimum clear height | `?minClearHeight=20` |
| `maxClearHeight` | number | Maximum clear height | `?maxClearHeight=40` |
| `minSpace` | integer | Inclusive minimum size of an available unit, in sq ft | `?minSpace=1000` |
| `maxSpace` | integer | Inclusive maximum size of an available unit, in sq ft | `?maxSpace=5000` |
| `fireNocAvailable` | boolean | Fire NOC availability | `?fireNocAvailable=true` |
| `hasCoordinates` | boolean | Only return warehouses with valid lat/long | `?hasCoordinates=true` |

**Multiple Values:**
Filters support multiple values using comma separation or multiple parameters:
```
?city=Mumbai,Delhi
?city=Mumbai&city=Delhi
```

A single text value retains case-insensitive partial matching; multiple values
use case-insensitive exact matching within that field. `locationMatch=exact`
trims city/state whitespace and groups the existing city aliases (for example,
Bangalore and Bengaluru). Micromarket requests always use this exact mode.

**Filtering and pagination:**

All filters are applied in PostgreSQL before counting and pagination. Results
use two buckets: warehouses with at least one approved website photo first,
then warehouses with no usable photos. Both buckets retain descending warehouse
ID order across pages. Missing photos and galleries containing only blocked,
pending, document, satellite or other rejected images belong to the second
bucket; listings remain visible and totals are unchanged. Bucket eligibility
uses the same approval and staff-override rules as the public gallery.
Approved originals must also have a browser-compatible original or WebP URL;
HEIC/TIFF-only galleries do not count as usable photos.

Complete catalogue/build walks request `sort=id`, so photo approvals cannot
move rows between their pages and the first page contains the actual highest ID
for the build cutoff. Visitor pages use the default photo ordering. Offset
pagination is not a session snapshot: a ranking or inventory change between
visitor page requests can move an item across the boundary. Build consumers
verify counts and unique IDs and reject incomplete walks.

Area bounds must match the same element
of `totalSpaceSqft`: `[5000, 100000]` does not match 10000–25000, while
`[5000, 15000]` does. Omit `maxSpace` for an unlimited upper bound. Null and empty
size arrays do not match an area requirement.

Micromarket matching uses the same named-tag and slug rules as `/micromarkets`,
intersected with the selected city and any other filters. It supports localities
without a standalone page. Unknown slugs return an empty result, never an
unfiltered search. Listing requests query the stored tags directly and do not
fetch or rebuild the overview catalogue or its statistics.

For example, page 2 of Hoskote warehouses with an available unit of at least
50,000 sq ft:

```http
GET /warehouses?city=Bengaluru&micromarket=hoskote&minSpace=50000&page=2&pageSize=21
```

Pagination totals describe the complete matching inventory, including for an
out-of-range page (which returns an empty `data` array). A zero-result search
has `totalItems: 0` and `totalPages: 0`, preserving the existing response contract.
Pages and page sizes must be positive integers; area bounds must be non-negative
integers with `minSpace <= maxSpace`. Values and offsets must fit a signed 32-bit
integer. Invalid parameters, malformed slugs and micromarkets without a city
return `400` with an `error` message.

**Response (200):**
```json
{
  "data": [
    {
      "id": 1,
      "address": "123 Industrial Area, Andheri East",
      "city": "Mumbai",
      "state": "Maharashtra",
      "totalSpaceSqft": [1000, 2000, 5000],
      "clearHeightFt": "25",
      "compliances": "ISO 9001, HACCP",
      "otherSpecifications": "24/7 Security, CCTV",
      "ratePerSqft": "150",
      "photos": ["url1.jpg", "url2.jpg"],
      "warehouseType": "General Storage",
      "zone": "Industrial",
      "micromarket": ["Andheri East"],
      "latitude": 19.1136,
      "longitude": 72.8697,
      "fireNocAvailable": true,
      "fireSafetyMeasures": "Fire extinguishers, sprinkler system"
    }
  ],
  "pagination": {
    "totalItems": 150,
    "totalPages": 15,
    "currentPage": 1,
    "pageSize": 10
  }
}
```

**Caching:**
- Responses are cached for 5 minutes (configurable via `CACHE_TTL` environment variable)
- Cache keys include all filter parameters
- Cache automatically invalidates after TTL expires
- The listing cache namespace is `warehouses:v10-images-first`. Keys include a
  hash of photo-bucket membership. One shared bucket cache lasts 30 seconds,
  and simultaneous cold requests share one scan per backend process. An image
  change moves a warehouse on the next bucket refresh or explicit cache clear.
  Actual gallery membership and approvals are read fresh on every response,
  including for the no-photo bucket; blocked photos never rely on this cache.
  Gallery fields are never cached. If an uncached ranking read fails, the endpoint
  returns 503 instead of silently changing order. `sort=id` skips the bucket scan.
  `Cache-Control: no-cache` bypasses reads and writes
  for a fresh build. Simultaneous fresh requests share only an ongoing ranking
  scan, separate from cached reads; completed fresh results are not retained.
  The page and count share a database snapshot within each
  request; cached responses and different requests can reflect different times.

Successful listing responses include `X-Wareongo-Listing-Filters: 4`, confirming
native filters, publication cutoff and explicit ID sorting. Website builds require
this header as well as the freshness acknowledgement; deploy this backend before
building the new website. The header does not change response bodies or caching.

**Validation:**

`npm run test:warehouse-filters` requires `WAREHOUSE_FILTER_TEST_DATABASE_URL`
pointing to a dedicated local PostgreSQL database named `wog_listing_filters`.
The suite creates fixture tables there and covers multi-page ranges, locality
membership parity with the overview catalogue, aliases, legacy response
compatibility, combined filters, invalid requests, SQL parameters, photo-bucket
pagination and cache refreshes. `npm run test:website-images` covers shared
approval eligibility; `npm run test:website-images:integration` covers real
image membership, gallery responses and ranking against the isolated image DB.
Run `npm run test:locations` and `npm run test:cache` for overview/cache regressions.

### Get Warehouse by ID
**GET** `/warehouses/{id}`

Retrieve detailed information for a specific warehouse.

**Path Parameters:**
- `id` (integer, required) - Warehouse ID

**Response (200):**
```json
{
  "id": 1,
  "address": "123 Industrial Area, Andheri East",
  "numberOfDocks": "5",
  "totalSpaceSqft": [1000, 2000, 5000],
  "clearHeightFt": "25",
  "city": "Mumbai",
  "state": "Maharashtra",
  "postalCode": "400069",
  "photos": ["url1.jpg", "url2.jpg"],
  "warehouseType": "General Storage",
  "zone": "Industrial",
  "compliances": "ISO 9001, HACCP",
  "otherSpecifications": "24/7 Security, CCTV",
  "ratePerSqft": "150",
  "googleLocation": "https://maps.google.com/...",
  "latitude": 19.1136,
  "longitude": 72.8697,
  "fireNocAvailable": true,
  "fireSafetyMeasures": "Fire extinguishers, sprinkler system"
}
```

**Error Responses:**
- `400` - Invalid warehouse ID format
- `404` - Warehouse not found or not visible
- `500` - Server error

### Gallery Images
List and detail responses both carry `images`: the selected public gallery
(approved photos only, at most eight, cover first; see `docs/image-pipeline.md`).
`photos` and `photosWebp` are legacy projections of the same list in the same
order, and `imageQuality` gives each image's quality metadata at the same
position.

**Image entry:**
```json
{
  "id": 4812,
  "originalUrl": "https://images.example/4812.jpg",
  "webpUrl": "https://images.example/webp/4812.webp",
  "jpegUrl": null,
  "displayUrl": "https://images.example/webp/4812.webp",
  "classification": "OUTDOOR",
  "documentKind": null,
  "caption": "Front facade with loading bays"
}
```

**Matching `imageQuality` entry:**
```json
{ "qualityTier": "T1", "coverSuitable": true, "width": 1600, "height": 900 }
```

- `qualityTier`: `T1`, `T2` or `T3`, the effective tier after any staff
  override and the resolution ceiling (longest side under 960 px caps at `T2`,
  under 640 px at `T3`).
- `coverSuitable`: the flag the gallery used to choose its cover: the
  assessment marked it cover-suitable, the view is an overview (interior,
  facade, dock, yard or land), and its widest 16:9 crop is at least 640 px.
- `width`, `height`: the assessed source size in pixels.

These four fields are additive and sit outside `images`, which stays the
shared image contract the dashboard compares against. Selection and order are unchanged, and the assessment itself
(view, scene, hashes, reasons) is never sent. Consumers should treat them as
optional, since an older backend omits them. They are read fresh on every
request with the rest of the gallery. Quality changes within a nonempty gallery
do not change its listing bucket. The policy header remains
`X-Wareongo-Image-Policy: approved-4-8-v1`.

## Location Overviews

### Derived Location Data
**GET** `/locations` and `/locations/{kind}/{slug}` (`kind` is `city` or `state`)

Cities and states with the figures derived from their visible listings, read by
the website build and the CMS. Cached for 10 minutes under `locations:v3`;
`Cache-Control: no-cache` bypasses the cache.

Every state entry carries `nearbyStates`: the states it shares a land border
with that also appear in `data.states`, ordered by listings (descending), then
name. Borders are a static config in `services/stateNeighbours.js`, each edge
written once and read both ways; a neighbour with no visible listings is left
out. Whether a neighbour has a published overview is for the consumer to check
against `/location-pages`. City entries have no `nearbyStates`.

**State entry (abridged):**
```json
{
  "kind": "STATE",
  "name": "Karnataka",
  "slug": "karnataka",
  "path": "/listings/state/karnataka",
  "nearbyStates": [
    { "name": "Maharashtra", "slug": "maharashtra" },
    { "name": "Telangana", "slug": "telangana" },
    { "name": "Tamil Nadu", "slug": "tamil-nadu" }
  ]
}
```

### Location Page Content
**GET** `/location-pages` and `/location-pages/{kind}/{slug}`

Published CMS content for city and state overview pages. Optional slots that
are null or empty are omitted rather than sent as `null`. Sections that belong
to one kind only are never sent for the other:

| Field | CITY | STATE |
|-------|------|-------|
| `corridorHeading`, `corridorProse` | yes | omitted |
| `complianceHeading`, `complianceProse` | yes | yes |
| `citiesHeading` | omitted | yes |
| `stateCities` | omitted | yes |

`stateCities` is the editor's city list for a state page's "Cities" section,
in display order, at most eight entries. It is sent as stored; the CMS
validates it on save:

```json
"stateCities": [
  { "name": "Bengaluru", "slug": "bengaluru", "image": null },
  { "name": "Mysuru", "slug": null,
    "image": { "url": "https://cdn.example/mysuru.webp", "alt": "Mysuru industrial area", "width": 1600, "height": 900 } }
]
```

`slug` is one of the state's `/locations` cities, or `null` for a city not in
our listings. `image` uses the `heroImage` shape and replaces the automatic
listing photo. A null or empty list is omitted, and means the website's
default: the state's four cities with the most listings.

`citiesHeading` and `stateCities` are new columns: apply
`scripts/sql/state-overview-v1.sql` before deploying this backend.

## Enquiries

### Create Enquiry
**POST** `/enquiries`

Submit a new enquiry from website visitors.

**Request Body:**
```json
{
  "name": "John Doe",
  "phoneNumber": "+91-9876543210",
  "email": "john@example.com",
  "source": "Website Contact Form"
}
```

**Field Validation:**
- `name` (required) - Non-empty string
- `phoneNumber` (required) - Valid phone number format
- `email` (optional) - Valid email format if provided
- `source` (required) - Non-empty string
- `companyName` - Required, non-blank string for warehouse sources (`warehouse-card-{id}-callback` and `warehouse-detail-{id}-callback`, including the legacy `-enquiry` suffix). Optional for general contact enquiries. Trimmed and stored as `company_name`; omitted or blank optional values are stored as null.

Warehouse enquiry example:
```json
{
  "name": "John Doe",
  "companyName": "Example Logistics",
  "phoneNumber": "+91-9876543210",
  "email": "john@example.com",
  "source": "warehouse-card-123-callback"
}
```

**Response (201):**
```json
{
  "id": 123,
  "name": "John Doe",
  "phoneNumber": "+91-9876543210",
  "email": "john@example.com",
  "source": "Website Contact Form",
  "companyName": null,
  "createdat": "2024-01-15T10:30:00.000Z"
}
```

**Email Notifications:**
- Automatic email notification sent to admin team
- Email failures do not affect enquiry creation
- Enquiry is always saved to database regardless of email status
- Company name is included in email notifications and the Sheets webhook payload.

**Deploying company-name support:**
1. Apply `scripts/sql/20260912_enquiry_company_name.sql` to add the nullable column before deploying the backend. Existing enquiries remain valid.
2. Generate the Prisma client (`npx prisma generate`, also run by `postinstall`) and deploy the backend and updated website together. Older warehouse forms cannot submit without a company name once backend validation is active.
3. Update the Google Apps Script from `scripts/google-sheets-webhook.gs`, preserving the deployed shared token, and publish a new deployment version. In Enquiries, the script reuses an existing Company / Company Name column or adds Company after the last used column. Existing custom columns and historical rows stay in place.
4. Open the exact Web app URL configured in `SHEETS_WEBHOOK_URL`. It must return `{"version":"enquiry-company-columns-v2"}`. Saving code or running `setupEnquirySheet` alone does not update the version serving webhook requests.

**Error Responses:**
- `400` - Missing or invalid required fields
- `500` - Database error

Both lead endpoints accept optional `gclid` and `pagePath` strings for CRM
delivery. Missing or malformed attribution is ignored without rejecting the
lead. These fields do not change the database record, Sheet columns or response.
CRM receives only fields present in the relevant form, independently of existing
email and Sheets processing. See README's Website CRM delivery section for setup.

## Customer Requests

### Create Customer Request
**POST** `/customer-requests`

Submit a detailed customer request with requirements.

**Request Body:**
```json
{
  "full_name": "Jane Smith",
  "phone_number": "+91-9876543210",
  "company_name": "ABC Logistics",
  "preferred_location": "Mumbai, Pune",
  "additional_requirements": "Need cold storage facility with 24/7 access"
}
```

**Field Validation:**
All fields are required and must be non-empty strings:
- `full_name` - Customer's full name
- `phone_number` - Valid phone number
- `company_name` - Company name
- `preferred_location` - Preferred warehouse locations
- `additional_requirements` - Detailed requirements
- `email` (optional) - Contact email for CRM; the existing JSON requirements contact email is also supported.
- `gclid`, `pagePath` (optional) - CRM attribution context, as described above.

**Response (201):**
```json
{
  "id": 456,
  "full_name": "Jane Smith",
  "phone_number": "+91-9876543210",
  "company_name": "ABC Logistics",
  "preferred_location": "Mumbai, Pune",
  "additional_requirements": "Need cold storage facility with 24/7 access",
  "created_at": "2024-01-15T10:30:00.000Z"
}
```

**Email Notifications:**
- Automatic email notification sent to admin team
- Email failures do not affect request creation
- Request is always saved to database regardless of email status

**Error Responses:**
- `400` - Missing or invalid required fields
- `500` - Database error

## System Management

### Health Check
**GET** `/health`

Check system health including database and Redis connectivity.

**Response (200) - Healthy:**
```json
{
  "status": "OK",
  "timestamp": "2024-01-15T10:30:00.000Z",
  "uptime": 3600.5,
  "services": {
    "server": "OK",
    "database": "OK",
    "redis": "OK"
  }
}
```

**Response (503) - Degraded:**
```json
{
  "status": "DEGRADED",
  "timestamp": "2024-01-15T10:30:00.000Z",
  "uptime": 3600.5,
  "services": {
    "server": "OK",
    "database": "ERROR",
    "redis": "OK"
  }
}
```

### Clear Warehouse Cache
**DELETE** `/cache/warehouses`

Clear all cached warehouse data. Useful after warehouse data updates.

**Response (200):**
```json
{
  "message": "Cache cleared successfully",
  "clearedKeys": 25
}
```

**Response (200) - No Cache:**
```json
{
  "message": "No cache entries found to clear"
}
```

## Error Handling

### Standard Error Response Format
```json
{
  "error": "Error Type",
  "message": "Detailed error description"
}
```

### Common HTTP Status Codes
- `200` - Success
- `201` - Created successfully
- `400` - Bad request (validation errors)
- `401` - Unauthorized (authentication required)
- `403` - Forbidden (insufficient permissions)
- `404` - Resource not found
- `429` - Rate limit exceeded
- `500` - Internal server error
- `503` - Service unavailable (health check degraded)

## Rate Limiting

### Authentication Endpoints
- **Limit:** 10 requests per 15 minutes per IP
- **Applies to:** `/api/auth/google-login`
- **Headers:** Standard rate limit headers included in response

### General Endpoints
- No rate limiting currently applied
- Consider implementing for production use

## Data Types

### Phone Number Format
Accepts various formats:
- `+91-9876543210`
- `+919876543210`
- `9876543210`
- `(+91) 9876543210`

### Photo Arrays
Photos are stored as JSON strings and parsed to arrays:
- Single photo: `["photo1.jpg"]`
- Multiple photos: `["photo1.jpg", "photo2.jpg", "photo3.jpg"]`

### Space Arrays
Total space is stored as integer arrays representing different available spaces:
- Example: `[1000, 2000, 5000]` means spaces of 1000, 2000, and 5000 sqft are available

## Environment Configuration

### Required Environment Variables
```env
# Database
DATABASE_URL=postgresql://user:password@host:port/database

# Redis Cache
REDIS_HOST=localhost
REDIS_PORT=6379
REDIS_USERNAME=default
REDIS_PASSWORD=your_password

# Authentication
GOOGLE_CLIENT_ID=your_google_client_id
JWT_SECRET=your_jwt_secret
JWT_EXPIRY=1h

# Email Notifications
EMAILJS_SERVICE_ID=your_service_id
EMAILJS_PUBLIC_KEY=your_public_key
EMAILJS_PRIVATE_KEY=your_private_key
EMAILJS_TEMPLATE_ID=your_template_id

# Server Configuration
PORT=3000
NODE_ENV=production
CACHE_TTL=300
CORS_ORIGINS=https://wareongo.com,http://localhost:3000
```

## Database Schema

### Warehouse Table
- Primary storage for warehouse information
- Includes location, specifications, and contact details
- Related to WarehouseData for extended information

### WarehouseData Table
- Extended warehouse information
- Fire safety details, coordinates, and technical specifications
- One-to-one relationship with Warehouse

### Enquiry Table
- Website enquiry submissions
- Basic contact information and source tracking

### CustomerRequest Table
- Detailed customer requirements
- Company information and specific needs

## Caching Strategy

### Redis Implementation
- Warehouse list queries are cached with filter-specific keys
- Cache TTL: 5 minutes (configurable)
- Automatic cache invalidation on TTL expiry
- Manual cache clearing via API endpoint

### Cache Key Format
```
warehouses:v10-images-first:page:{page}:size:{pageSize}:filters:{normalizedFilters}:images:{bucketHash}
```

### Cache Considerations
- Space filters and photo-bucket ordering apply before database pagination
- Complex filters may result in cache misses
- Production environments should monitor cache hit rates

## Security Considerations

### Authentication
- Google OAuth integration for user verification
- JWT tokens with configurable expiry
- Role-based access control (admin/user)

### Data Protection
- Contact information excluded from public warehouse listings
- Input validation on all endpoints
- SQL injection protection via Prisma ORM

### Rate Limiting
- Authentication endpoints protected against brute force
- Consider implementing general rate limiting for production

## Performance Optimization

### Database Indexing
- Optimized indexes for common query patterns
- GIN indexes for array and text search operations
- Composite indexes for multi-field queries

### Caching
- Redis caching for expensive warehouse queries
- Configurable TTL for different environments
- Efficient cache key generation

### Query Optimization
- Selective field retrieval to minimize data transfer
- Pagination to handle large datasets
- Efficient filtering with database-level operations

## Monitoring and Logging

### Health Monitoring
- Comprehensive health check endpoint
- Database and Redis connectivity verification
- System uptime tracking

### Error Logging
- Structured error logging for debugging
- Email notification failure tracking
- Authentication attempt logging

### Performance Metrics
- Consider implementing metrics collection
- Monitor cache hit rates
- Track API response times
