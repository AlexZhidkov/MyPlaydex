# 13-Category Taxonomy, Top-Level `other`, and `gemini-decision-2` Classification

MyPlaydex expands its Activity `category` taxonomy from 9 to 13 canonical categories (`sports`, `health`, `arts`, `music`, `community`, `family`, `food`, `hobbies`, `outdoors`, `business`, `markets`, `social`, `other`), renames `travel` to `outdoors` (with `travel` retained as a legacy input/query alias), promotes `other` to a top-level Category (changing the unrecognized-category default from `'sports'` to `'other'`), and expands `CANONICAL_SPORTS` from 11 to 17 sports (`martial-arts`, `swimming`, `water-sports`, `cycling`, `netball`, `golf`, plus the existing 11). To reclassify noisy multi-vertical feeds cheaply and accurately, ingestion and backfill use the Gemini Decisions API (`gemini-decision-2` via `/v1beta/decisions`) in a single two-question `choice` request per eligible Activity.

## Considered Options

1. **Keep 9 Categories with `sports` as Default Fallback**: Rejected. Auditing 7,864 live Firestore Activities showed 2,066 (`26%`) in `sports / other`, mixing genuine unlisted sports (martial arts, swimming, rowing, netball, cycling, golf) with non-sport listings (BNI networking, comedy nights, markets, raves, playgroups).
2. **Multi-Category Tags + Inclusive/Exclude Filter UI**: Rejected for now. Keeping a single primary `category` per Listing keeps Firestore queries, UI badges, Admin editing, and single-pass `choice` classification simple; inclusive-only category chips avoid extra filter modal complexity.
3. **Generative LLM (`gemini-3.1-flash-lite`) Classification vs. `gemini-decision-2`**: Selected `gemini-decision-2`. The Decisions API returns calibrated probabilities with zero output tokens and bills shared input once across multiple questions ($0.10 / 1M input tokens), allowing both `category` and `sport_subcategory` to be evaluated in one ~120–170 ms call.

## Consequences

- **Domain & Subcategory Invariants (`public/shared/listing-domain.js`, `src/sanitizer.js`)**:
  - `CANONICAL_CATEGORIES` defines the 13 canonical categories and `CANONICAL_SPORT_SLUGS` defines the 17 sport slugs.
  - `resolveActivitySubcategory` returns `category` immediately whenever `category !== 'sports'`, preventing non-sport Activities from inheriting accidental sport keywords from titles; `sports / other` ("Other Sports") now strictly represents genuine sports outside the 16 named sports.
  - Legacy `'travel'` values in crawler configs, query filters, and MCP inputs map cleanly to `'outdoors'`.
- **Cost & Curation Guardrails (`src/activity-classifier.js`)**:
  - Classification skips Admin-curated records (`'category'` or `'subcategory'` in `curated_fields`), deterministic single-sport crawlers (`volleyball_wa`), and unchanged records whose `classification_meta.input_hash` (keyed on title, truncated description, organizer, venue, model, and `CATEGORY_TAXONOMY_VERSION`) matches.
  - Confidence `< 0.50` on `category` falls back to `'other'` without flagging `needs_review`; API failures fail open to the deterministic sanitizer category.
  - Organizers and Venues are not classified directly by the API; instead, backfill derives their `category`/`subcategory` as the mode of their linked Activities (preferring non-`'other'` on ties), skipping any entity with curated category fields.
