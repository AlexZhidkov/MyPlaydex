# Ingestion-Time Activity Deduplication and Multi-Source Merging

To prevent duplicate Activities across Eventbrite, Meetup, Facebook, and Greater Perth council calendars—as well as same-source ID drift and recurring vs. dated-occurrence collisions left open in [ADR 0009](0009-council-crawler-platform-adapters-and-venue-fallback.md)—MyPlaydex deduplicates Activity records at ingestion time into one canonical `/activities` document retaining its first-seen document ID, tracks all merged `Source Reference` links on the document, merges metadata using deterministic source precedence, flags borderline matches as `Unreviewed Listing`, surfaces verified secondary links on Activity cards, and provides a `--dry-run`/`--apply` CLI cleanup tool for existing records.

## Considered Options

1. **Client-Side Feed Deduplication Only (Keep Source-Keyed Docs in Firestore)**: Rejected because duplicate documents in `/activities` inflate Firestore document reads, complicate human curation and TTL retention, and leave the underlying database polluted.
2. **Content-Hash Canonical Document IDs**: Rejected because migrating away from `${source}_${source_id}` document IDs requires rewriting all existing `/activities` records and breaks document ID stability whenever an Activity title or Venue string changes slightly.
3. **Ingestion-Time Deduplication with First-Seen Document ID and `Source Reference` Merging**: Selected. Preserves existing `${source}_${source_id}` document IDs for backward compatibility with [ADR 0009](0009-council-crawler-platform-adapters-and-venue-fallback.md) while storing all matched `source_keys` and `sources` (`Source Reference` records) on the canonical Activity document so re-crawls from any source resolve idempotently.

## Consequences

- **Duplicate Identity & Matching Guardrails**:
  - High-confidence auto-merge requires: (1) matching date (or matching weekday when comparing a weekly recurring Activity with a dated occurrence) and both records having `start_time` within ±30 minutes, (2) matching canonical `venue.id` or non-fallback coordinates within ≤250 m, and (3) strong title similarity (normalized token Jaccard ≥ 0.65, or all tokens of the shorter title contained in the longer with ≥ 2 tokens) or matching canonical `organizer.id` with moderate title similarity (Jaccard ≥ 0.35).
  - Suburb-centroid and `unmatched_venue` fallback coordinates are strictly excluded from proximity matching so unrelated Activities sharing a suburb fallback pin never collide.
  - Distinct dates of a multi-date series remain separate occurrences; same title at different Venues or different start times on the same date remain distinct Activities.
- **Booking Links**:
  - Council detail pages usually link to the page that takes bookings, which is the ticketing copy of the same Activity. The OpenCities adapter stores that link as `booking_url` when the page has exactly one (`toBookingUrl` in `src/ticketing-hosts.js`). It is not a `Source Reference`, because nothing was crawled from it.
  - Two Listings auto-merge when the `booking_url` of one is a source URL of the other, their dates match, both `start_time` values are within ±30 minutes, and their titles are strongly similar. No Venue or location check applies, because a stored Venue can be wrong. `not_duplicate_of` still does.
  - Of 10 council and ticketing pairs flagged on 2026-12-25, 9 were linked this way, although the review scored them 34–79%.
- **Organizer of a Merged Activity**:
  - A linked Organizer outranks one that is named but not matched, which outranks none, whatever the source priority. A name that is only the Activity's title ranks below any other name, even on an approved Listing, because the title used to stand in for a missing Organizer. An `Admin`-curated Organizer always wins.
- **Borderline Match Handling**:
  - Candidates on the same date with `start_time` within ±60 minutes (or missing `start_time` on one side) and matching Venue or ≤500 m non-fallback proximity with weaker title similarity (Jaccard ≥ 0.25) or same Organizer—or same date, exact normalized title, and same Organizer when one side uses a fallback Venue—are kept separate and flagged as `Unreviewed Listing` (`needs_review: true`, `review_reason: 'possible_duplicate'`, storing `duplicate_candidate_id`).
- **Source Precedence & Metadata Merging**:
  - Primary outbound `source_url` follows deterministic source priority `eventbrite > meetup > council > facebook`, with `verified: true` always taking precedence over unverified URLs.
  - Non-URL fields (`description`, `cost`, `venue`, `organizer`, `demographics`) prefer the more complete or specific value (such as a matched canonical Venue over a fallback centroid, or populated descriptions/prices over empty values), using source priority to break ties while preserving human-approved curation when `needs_review === false`.
- **Recurring vs. Dated Collisions**:
  - High-confidence matches between a perpetual `recurrence: 'weekly'` Activity and a dated occurrence are absorbed into the weekly Activity (retaining `recurrence: 'weekly'` and attaching the dated `Source Reference`), while divergent-title overlaps are flagged as `Unreviewed Listing` only when they also share weak title similarity (Jaccard ≥ 0.25) or the same canonical Organizer; unrelated titles from different Organizers remain distinct.
  - Only a genuine weekly Activity absorbs a dated occurrence. When the title or description of either side shows the weekly label is wrong (`resolveOneOffSchedule` in `src/schedule-recurrence.js`), the merge keeps the date and `expire_at` instead (#141). Trade-off: a genuine weekly Activity whose text never says it repeats becomes dated if the merged occurrence's description names a single matching date.
- **Parser Stability, Link Failover, UI & Cleanup**:
  - Council Kentico/Kendo adapters replace unstable `index + 1` ID fallbacks with deterministic URL (or title + date) slugs; Facebook recurring `child_events` avoid emitting a duplicate bare parent Activity for the same date.
  - Pre-write URL verification probes secondary `Source Reference` URLs in priority order and promotes the first healthy link to primary before degrading an Activity to an `Unverified Listing`.
  - Discovery Activity cards keep whole-card click opening the primary verified link and render a compact `Also on: ...` row for additional verified `Source Reference` links whose URL differs from the primary (without triggering card navigation).
  - A reusable CLI deduplication script scans existing `/activities` in `--dry-run` mode by default and merges/deletes redundant records under `--apply`.
  - Merging two stored records keeps the `curated_fields` values of both; where both curated the same field, the anchor record's value wins (#142).
- **Repairing One-Offs Already Stored as Weekly** (`src/repair-one-offs-cli.js`, planned by `src/one-off-repair.js`, #142):
  - `npm run repair:one-offs` previews and writes nothing: it lists each affected Activity with its evidence, current schedule and proposed action. After reviewing that, `npm run repair:one-offs -- --apply` writes the changes. `--project=<id>`, `--use-adc` and `--log-file=<path>` work as in the other maintenance CLIs.
  - Actions: set a known date and its `expire_at`; merge with a correct record that already exists, keeping that record's dates, the first-seen ID and all `Source Reference` links; remove a one-off whose stated last day is before today in AWST; or, when no date can be resolved, store it undated as an `Unreviewed Listing` with `review_reason: 'missing_date'`, which hides it from discovery until an `Admin` dates it. This applies even to a Listing already approved with `needs_review: false`.
  - Removal is deliberately immediate, without the 24-hour grace window of [ADR 0005](0005-firestore-native-ttl-retention-and-timestamp-migration.md): these records were never correct, and #142 asks for past ones to go.
  - A one-off that states no date takes one only from a current record with the same title, and is never removed on a date it does not state itself.
  - A year-less date is read as of the record's `created_at` and `updated_at`; if those give different years, the date counts as unknown. An `Admin`-curated `schedule` is listed but never changed.
- **Repairing Activities Stored at the Wrong Venue** (`src/repair-venues-cli.js`, planned by `src/stored-venue-repair.js`):
  - `npm run repair:venues -- --venue=<id>` previews and writes nothing; adding `--apply` writes the changes. It re-reads the source page of every Activity at that Venue and moves those whose JSON-LD states another one.
  - A crawl cannot correct these, because an Activity with `needs_review: false` keeps its stored Venue. The repair overrides that, but never an `Admin`-curated `venue`.
  - Only a confident match moves an Activity. One whose page states no Venue, several, or one that cannot be matched is listed and left alone.
