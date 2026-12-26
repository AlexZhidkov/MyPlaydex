# Open Sessions, Not Class Timetables

MyPlaydex is for people who want to discover something new, not for people who have already joined a class and want its timetable. Organizer websites therefore contribute weekly Activities only when they are an **Open Session** that a newcomer can join for a single visit. Weekly classes, lessons, courses, coaching and squad training are left out. This reverses the timetable ingestion in [ADR 0013](0013-firecrawl-activity-extraction-and-directory-harvesting.md), except for leisure-centre group fitness PDFs.

## Considered Options

1. **Stop crawling `/classes/` pages only**: Rejected as insufficient. They supplied 269 of 9,750 Activities, while weekly entries from Organizer websites numbered 1,977 (2026-12-25); most came from homepages and pages such as `/training` and `/programs`.
2. **Remove every weekly Activity from Organizer websites**: Rejected because it also loses social tennis, running groups and drop-in nights, which are what the app is for.
3. **Judge each weekly entry by how a newcomer would attend**: Selected.

## Consequences

- **One rule** (`src/timetabled-classes.js`) defines the session types `open_session`, `class_or_training` and `not_a_session` (general access, opening hours, or a summary of a whole class program). Only weekly entries are covered; a dated workshop or course stays.
- **Crawling**: `classes`, `timetable`, `timetables`, `class-timetable` and `class-schedule` path segments are never selected from an Organizer website, and `/classes` and `/timetable` are no longer high-signal keywords. An Organizer whose saved website is itself such a page is still scraped, and the rule applies to it.
- **Extraction**: Gemini Flash labels each entry's `session_type`, and the last two types are dropped when weekly. The page cache key carries the rule's version, so unchanged pages are extracted once more after a change.
- **Exception**: group fitness timetable PDFs on the seeded leisure-centre hosts (`isLeisureCentreTimetableUrl`) keep their classes.
- **Published Activities**: `npm run cleanup:timetabled-classes` asks `gemini-decision-2` about each one, lists the outcome and writes nothing. `npm run cleanup:timetabled-classes -- --apply` removes only what a preview has judged, when the probabilities of the two excluded types add up to at least 0.85. Below that it is listed as unsure and kept. Anything an `Admin` curated or another source also lists is kept.
- **Stale auto-delete**: when a page still yields an open session, a clean re-crawl also removes the classes stored from that page, without a preview (ADR 0013).
- **Trade-offs**: the judgement is a model's, so some borderline sessions will be kept or dropped wrongly. An open session listed only on a `/classes` or `/timetable` page is missed. Weekly entries from councils, Humanitix and other sources are unaffected.
