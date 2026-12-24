# Google Places Entity Curation and Human Review Workflow

To establish a clean, canonical directory of physical locations and clubs without polluting `/venues` with noisy or duplicated crawler strings, MyPlaydex populates `/venues` (and baseline `/organizers`) via an on-demand local Google Places API (New) sync using Pro-tier fields, prohibits automated crawlers from creating new `/venues` documents, links crawled activities against existing canonical entities, and flags crawler-created `/organizers` and unmatched/uncertain links as Unreviewed Listings (`needs_review: true`) for human curation.

## Considered Options

1. **Unrestricted Crawler Upserts into `/venues` and `/organizers` (ADR 0001 / ADR 0004 status quo)**: Rejected because activity and directory crawlers produce inconsistent venue names, suburb-centroid fallback pins, and duplicate facility records that degrade directory quality.
2. **Strict Rejection of Unmatched Activities or Crawler-Discovered Organizers**: Rejected because informal community groups and casual clubs often lack a Google Maps Place listing; dropping them would hide valid community activities before a human curator can review them.
3. **Google Places Canonical Venue Catalog + Crawler Entity Matching with Human Review Flag (`needs_review`)**: Selected. `/venues` is populated exclusively from Google Places API (New); crawlers match against existing `/venues` and `/organizers`, create new `/organizers` only with `needs_review: true`, flag activities with unmatched or uncertain entity links as `needs_review: true`, and preserve human-approved (`needs_review: false`) records across subsequent crawler runs.

## Consequences

- **Supersedes Automatic Venue Upserts in ADR 0001 & ADR 0004**:
  - Activity crawlers (`stirling`, `meetup`, `eventbrite`) and directory crawlers (`dlgsc`, `volleyball_wa`) never create or upsert documents in `/venues`.
  - `/venues` is populated exclusively by the local on-demand Google Places sync (`src/places-sync.js`).
- **Cost-Controlled Google Places API (New) Sync**:
  - Requests strictly Pro-tier fields via `X-Goog-FieldMask` (`places.id`, `places.displayName`, `places.formattedAddress`, `places.location`, `places.types`, `places.primaryType`, `places.businessStatus`), omitting Enterprise contact fields (`websiteUri`, `nationalPhoneNumber`, `regularOpeningHours`) to minimize API costs.
  - Filters out `CLOSED_PERMANENTLY` places, stores `google_place_id`, `primary_type`, and `google_types`, and deduplicates against existing Firestore documents by `google_place_id` before falling back to deterministic slug IDs (`venue_${slug}_${geohash6}` and `org_${slug}`).
- **Crawler Matching & Human Review (`needs_review`)**:
  - Google Places records are written with `needs_review: false, review_reason: null`.
  - Crawler-created `/organizers` missing from `/organizers` are upserted with `needs_review: true, review_reason: 'crawler_created'`.
  - Activities whose Venue or Organizer match is uncertain or missing remain published in `/activities` (with `venue.id: null` when the venue is unmatched) and are marked `needs_review: true` with `review_reason` (`'unmatched_venue'`, `'uncertain_venue_match'`, `'unmatched_organizer'`, or `'uncertain_organizer_match'`).
  - An uncertain Organizer match keeps the name the source gave, with `organizer.id: null`, and writes nothing to `/organizers`. It never takes the candidate's name, ID or location, because similar names often belong to unrelated Organizers from the same place ("City of Swan" and "Swan City Titans") (#143).
  - A council (`src/councils.js`) matches only a record with its own full name, never a club or one of its own facilities that shares its place name (#143).
  - Resolving the Venue clears only the Venue's review reason, so an uncertain or missing Organizer match still reaches an `Admin` (#143).
  - Pre-write merge logic in `src/firestore-adapter.js` preserves `needs_review: false` and human-curated fields/links on re-crawl so manual approvals are never overwritten by daily crawler runs.
- **Outbound Google Maps Navigation via `google_place_id`**:
  - Matched Activity venue snapshots embed `google_place_id` alongside `{ id, name, coordinates, geohash }`.
  - `createOutboundDirectionsUrl()` in `src/discovery-ui.js` appends `&query_place_id=${google_place_id}` when available so outbound links open the exact Google Maps Place profile, falling back to coordinate search when `google_place_id` is absent.
- **Organizer Website Ownership** (`src/organizer-website-policy.js`, #143):
  - An Activity's own link is never stored as its Organizer's `website`: it says where the Activity was listed, not who runs it.
  - A stated `website` is dropped when it is a page about one Activity (on a ticketing site, or in an `/events/`-like section of a site not named after the Organizer), or is on the site of a council or major Venue that the Organizer is not named after. "City of Gosnells - Leisure World" may use the council's site; "Gosnells City Football Club" may not.
  - The Organizer website and Facebook link syncs skip stored websites that fail this check, because everything found there would be credited to that Organizer. `--organizer=<id>` still overrides it in the website sync.
- **Repairing Wrong Credits and Websites** (`src/repair-organizer-credits-cli.js`, planned by `src/organizer-credit-repair.js`, #143):
  - `npm run repair:organizer-credits` previews and writes nothing. After reviewing that, `npm run repair:organizer-credits -- --apply` writes the changes.
  - A council's Activity credited to a lookalike is credited to the council. A major Venue's own show is credited to nobody, as Venue syncs do. An Activity found by crawling a website that was never the Organizer's is credited to nobody and flagged `unmatched_organizer`, unless its text or its site's name points to that Organizer.
  - Trade-off: some of the last group were right, but nothing stored shows which, and no credit is better than a wrong one.
  - Clearing stored websites is specific to this reviewed command. The syncs still never do it, as [ADR 0013](0013-firecrawl-activity-extraction-and-directory-harvesting.md) requires.
  - Credits are written before websites are cleared, because the wrong websites are the evidence for the credits. `Admin`-curated credits and websites are listed but never changed.
