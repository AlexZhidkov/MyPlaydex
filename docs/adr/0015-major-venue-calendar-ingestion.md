# Major Venue Calendar Ingestion and Direct Ticketing Links

To ingest major concerts, stadium sports, theatre, comedy, and family `Activity` listings across Greater Perth without fighting enterprise anti-bot walls or violating the Terms of Use of closed ticketing platforms like Ticketek (`premier.ticketek.com.au`), MyPlaydex ingests directly from the official "What's On" calendars of a curated list of major Greater Perth `Venue`s via a dedicated `HPt640` CLI (`src/venue-website-sync.js` + `src/major-venue-seeds.js`) reusing the Firecrawl + JSON-LD + Gemini Flash pipeline ([ADR 0011](0011-firecrawl-local-sidecar-and-js-fallback.md), [ADR 0013](0013-firecrawl-activity-extraction-and-directory-harvesting.md)), emitting discrete dated `Activity` records anchored to canonical `Venue` documents with `source: 'venue_website'`.

## Considered Options

1. **Direct Scraping of `premier.ticketek.com.au`**: Rejected because Ticketek offers no public API or open affiliate feed, enforces strict enterprise WAF/bot mitigation and waiting rooms, and prohibits scraping in its ToS; crawling major `Venue` calendars directly also generalizes beyond Ticketek to Ticketmaster, Moshtix, and Arts & Culture Trust venues.
2. **Commercial Partner Feed / Paid Aggregator (e.g., Ticketek/TEG partner API or PredictHQ)**: Rejected for now due to commercial onboarding friction and recurring API cost when ~12–15 major Perth `Venue` websites cover the target volume cleanly.
3. **Bolting Major Venues onto `src/organizer-website-sync.js`**: Rejected because `organizer-website-sync.js` is already ~1,000 lines focused on long-tail club drips, PDF timetables, and directory harvesting with 7d/30d backoff and a 5-URL-per-domain cap, whereas major venues need explicit "What's On" seeds, higher show-page caps, and faster refresh cadences.
4. **Dedicated Major-Venue Calendar Ingestion (`src/venue-website-sync.js` + `src/major-venue-seeds.js`)**: Selected.

## Consequences

- **Modifies [ADR 0010](0010-activity-deduplication-and-source-merging.md) and [ADR 0013](0013-firecrawl-activity-extraction-and-directory-harvesting.md)**:
  - Adds `source: 'venue_website'` to `SOURCE_PRIORITY` above `council` and below `meetup`: `eventbrite > meetup > venue_website > council > organizer_website > facebook`, so official venue calendars outrank aggregator blurbs (Visit Perth, Facebook) while keeping `organizer_website` scoped to local clubs.
- **Curated Venue Seeds & All-Vertical Scope**:
  - `src/major-venue-seeds.js` maintains a curated registry of ~12–15 major Greater Perth ticketed `Venue`s (e.g., Optus Stadium, RAC Arena, Crown Perth, Perth Concert Hall, PCEC, HBF Park, HBF Stadium, HBF Arena, Mandurah PAC, His Majesty's Theatre, State Theatre Centre, Astor Theatre, Fremantle Arts Centre) regardless of ticketing provider.
  - All commercial verticals (sports, music, arts, family, community, etc.) are mapped into the existing 9 canonical categories ([ADR 0008](0008-nine-category-taxonomy-and-eventbrite-drip-sync.md)).
- **Two-Stage, Cache-First `HPt640` Extraction**:
  - Scrapes each venue's "What's On" index page first; fans out to individual show detail pages only when start times or multi-session dates are missing, caching scraped detail URLs (7–14 days) and capping new detail scrapes per run (~25–30) to respect `HPt640` serial concurrency (`1`).
- **Discrete Dated `Activity` Records & `Venue`-Anchored Modeling**:
  - Multi-performance theatre/comedy runs emit one discrete dated `Activity` per performance date/time, capped at the existing 6-month horizon ([ADR 0013](0013-firecrawl-activity-extraction-and-directory-harvesting.md)).
  - Activities anchor to their canonical `Venue` without auto-creating `/organizers` documents for national touring promoters and without triggering `Unreviewed Listing` (`unmatched_organizer`) flags solely for lacking a local `Organizer`.
- **Single Outbound `Source Reference` & Direct Verification Bypass**:
  - Each venue-scraped `Activity` stores a single `Source Reference`: the extracted direct ticketing checkout URL (e.g., `premier.ticketek.com.au`) when present on the show page, falling back to the venue's own event detail page otherwise (no redundant dual `Also on:` link for the same scrape).
  - `venue-website-sync.js` skips `src/url-verifier.js` and sets `verified: true` directly (matching `src/facebook-sync.js` and `src/organizer-website-sync.js`) so WAF-protected ticketing checkout links are not falsely degraded to `Unverified Listing`. Global retirement of `src/url-verifier.js` ([ADR 0003](0003-ingestion-url-verification-and-unverified-listings.md)) remains a separate future decision.
