# Places-Verified Crawler Venues, Sub-Space Normalization, and Shared-Host Crawl Deduplication

status: accepted

Amends [ADR 0006](0006-google-places-entity-curation-and-human-review.md) and [ADR 0013](0013-firecrawl-activity-extraction-and-directory-harvesting.md).

Dedicated studios, dojos, and multi-branch clubs (such as martial arts schools, gymnastics centres, and swim schools) frequently operate out of their own physical facilities that are absent from the baseline Google Places Nearby sweep in `src/places-sync.js`. Previously, crawlers could not create `/venues` documents, sub-space suffixes (`- Floor 1`, `Room B1`) broke name-only matching, and multi-branch brands with several `/organizers` sharing one domain were crawled repeatedly under sibling branch Organizers. To resolve this cleanly across the general ingestion pipeline without polluting `/venues`, we introduce:

1. **On-demand Places-verified `/venues` creation** (`src/places-venue-lookup.js`),
2. **Sub-space qualifier normalization** in venue matching and LLM extraction, and
3. **Shared-host crawl deduplication** with canonical parent Organizer selection in `src/organizer-website-sync.js`.

## Considered Options

1. **Bespoke Website-Specific Crawlers (e.g. an ATI Martial Arts crawler)**: Rejected because over 500 `organizer_website` Activities and 100+ shared-domain multi-branch Organizers exhibit the same failure modes; one-off crawlers create maintenance debt and still cannot resolve missing `/venues` under ADR 0006.
2. **Unrestricted Crawler Upserts into `/venues`**: Rejected because raw scraped `venue_name` values contain sub-space variants (`ATI Martial Arts Joondalup - Floor 1` vs `ATI Joondalup Floor 1`), leaked class titles (`Tiny Tumble`), `"Online"`, and suburb-centroid fallbacks that would degrade `/venues` directory quality.
3. **Places-Verified On-Demand `/venues` Creation + Sub-Space Normalization + Shared-Host Deduplication**: Selected. Crawlers may create new `/venues` documents **only** when verified by a Greater Perth-bounded Google Places Text Search (`places:searchText`, Pro-tier fields, locally cached and budget-capped), flagged as Unreviewed Listings (`needs_review: true, review_reason: 'crawler_created'`), while Activities link cleanly to the newly resolved Venue so an Admin reviews one Venue instead of dozens of Activities.

## Consequences

- **Amends ADR 0006 (`/venues` Creation Boundary)**:
  - Automated crawlers still never write unverified raw venue strings or suburb-centroid fallbacks to `/venues`.
  - When `matchVenueByNameOnly` misses a real facility name, crawlers (starting with `src/organizer-website-sync.js`) may resolve it via `src/places-venue-lookup.js` (`places:searchText` with the same Pro-tier `X-Goog-FieldMask` as `src/places-sync.js`, biased to Greater Perth and validated within `MAX_PERTH_RADIUS_KM`).
  - Lookups are gated by a non-venue pre-filter, a name-similarity check against the returned Place, a 30-day local file cache (for both hits and misses), and a per-run lookup cap (default `50`).
  - Newly created `/venues` documents carry `google_place_id`, exact coordinates, and `needs_review: true, review_reason: 'crawler_created'`; linked Activities clear `unmatched_venue` (`needs_review: false` unless another review flag applies) so approving the single Venue resolves the entire batch.
  - Existing `/venues` matched by `google_place_id` or deterministic ID are reused in-place without overwriting approved records.
- **Sub-Space Qualifier Normalization**:
  - `src/entity-matcher.js` strips leading/trailing sub-space qualifiers (e.g. `- Floor 1`, `Floor 1`, `Room B1`, `Studio 2`, `Court 3`, `Mat 1`, `Hall A`) when matching venue names against `/venues` (and before Places lookup).
  - `src/gemini-flash-client.js` instructs Markdown extraction to emit facility-level venue names without room/floor suffixes.
- **Shared-Host Crawl Deduplication & Parent Organizer Model**:
  - Multi-branch brands sharing one website are modeled as one canonical parent Organizer operating across multiple branch Venues.
  - `src/organizer-website-sync.js` deduplicates organizer crawl targets by normalized host and selects the canonical parent Organizer by preferring: (1) approved (`needs_review: false`) records, (2) non-legal-entity / non-suburb-suffixed names, and (3) shortest name (tie-broken by active Activity count).
