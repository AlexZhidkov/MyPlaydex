# LLM-Assisted Duplicate Activity Review and Suppression

To clear borderline `possible_duplicate` `Unreviewed Listing` queues without adding backend server infrastructure or exposing `GEMINI_API_KEY` to `/admin`, MyPlaydex runs a batched Gemini structured-JSON review pass inline at the end of every Activity ingestion/sync pipeline (`crawl`, `sync:eventbrite`, `sync:humanitix`, `sync:facebook`, `sync:organizer-websites`, `sync:venues`) as well as in `npm run dedupe:activities` with tiered autonomy (`high`/`medium` confidence auto-resolve; `low` confidence falls back to `/admin` with persisted rationale), reuses deterministic merge logic, and stores symmetric `not_duplicate_of` suppression lists so dismissed pairs are never re-flagged or re-evaluated.

## Considered Options

1. **Live `/admin` LLM Button via Cloud Functions / Backend Proxy**: Rejected because MyPlaydex operates as zero-backend static Firebase Hosting plus local Node CLI pipelines; adding server/proxy infrastructure solely for internal duplicate triage introduces unnecessary operational surface.
2. **Advisory-Only LLM Suggestions or Full Autonomy**: Advisory-only rejected because it still requires manual clicks for obvious duplicates and false positives; full autonomy rejected because sparse or ambiguous pairs need human inspection of external links in `/admin`.
3. **CLI-Only Tiered-Autonomy Gemini Review in `dedupe:activities` with Symmetric `not_duplicate_of` Suppression**: Selected. Reuses the existing zero-dependency Gemini Flash structured-JSON client (`GEMINI_API_KEY`), defaults to `--dry-run`, auto-resolves `high`/`medium` confidence pairs, surfaces `low`-confidence rationale in `/admin`, and scopes strictly to existing `possible_duplicate` borderline pairs from [ADR 0010](0010-activity-deduplication-and-source-merging.md).

## Consequences

- **Execution Surface & Flags**:
  - Runs inline at the end of every ingestion/sync pipeline (`crawler-runner.js`, `eventbrite-sync.js`, `humanitix-sync.js`, `facebook-sync.js`, `organizer-website-sync.js`, `venue-website-sync.js`) via `reviewIngestionBorderlineDuplicates` when `GEMINI_API_KEY` is present (with `--no-llm` opt-out), so obvious false positives and cross-source duplicates are resolved before hitting `/admin`.
  - Also runs inside `dedupe:activities` (`--no-llm`, `--model=` defaulting to `gemini-3.1-flash-lite`, and `--recheck`) for full-catalog sweeps and re-evaluating previously persisted `low`-confidence pairs.
  - Evaluates ~10 pairs per batched structured-JSON request using stored Firestore fields only (no live URL scraping).
- **Tiered Autonomy & Domain Rubric**:
  - `high`/`medium` `duplicate`: merges via deterministic `mergeClusterPair` / `mergeMatchedActivities` (first-seen survivor ID per [ADR 0010](0010-activity-deduplication-and-source-merging.md), merged `Source Reference` links, `curated_fields` protection per [ADR 0016](0016-admin-curation-workspace-and-curated-fields.md), redundant doc deleted).
  - `high`/`medium` `distinct`: clears `possible_duplicate` (preserving `needs_review` if another review reason applies) and writes symmetric `not_duplicate_of: string[]` on both `Activity` documents.
  - `low` confidence: keeps `Unreviewed Listing` flagged, persists `duplicate_review` (`{ verdict, confidence, reason, candidate_id, model, reviewed_at }`) for display in `/admin`'s side-by-side duplicate dialog, and skips re-evaluation on subsequent runs unless `--recheck` is passed.
  - Prompt rubric explicitly treats cross-source matches, minor title/time wording variance, and dated occurrences of the same weekly recurring `Activity` as `duplicate`; treats distinct skill levels, age groups, gender divisions, concurrent multi-room sessions, and separate dates of a series as `distinct`; and routes sparse/ambiguous pairs to `low` confidence.
- **Suppression Across Both CLI & `/admin`**:
  - Both deduplication passes and `/admin` "Dismiss flag" write and respect symmetric `not_duplicate_of`, preventing re-flagging and repeat LLM spend.
  - Clearing or deleting either `Activity` in `/admin` also removes any stored `duplicate_review` metadata.
