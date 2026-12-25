# `gemini-decision-2` Duplicate Activity Review and Widened Fallback/2 km Funnel

Supersedes [ADR 0017](0017-llm-duplicate-activity-review.md)'s `gemini-3.1-flash-lite` structured-JSON review engine and extends [ADR 0010](0010-activity-deduplication-and-source-merging.md)'s borderline candidate funnel. Live A/B benchmarking across 7,864 Firestore `/activities` (88 pairs: all 8 classic borderline + 40 same-venue paraphrased + 40 fallback/≤2 km pairs) showed `gemini-decision-2` (`/v1beta/decisions`) achieving 100% directional agreement with `gemini-3.1-flash-lite` at **5.2x faster wall-clock latency** (97 ms/pair vs. 506 ms/pair on Flex), with calibrated probabilities replacing overconfident `high`/`medium`/`low` self-ratings (84/88 `high` on Flash-Lite vs. 74/88 `P(dup) <= 0.10` and graded `0.23–0.81` ambiguity on Decision 2).

## Considered Options

1. **Keep `gemini-3.1-flash-lite` (Flex) Structured-JSON Batches**: Rejected. Slower (~506 ms/pair on Flex), prone to overconfident `high` buckets (`84/88`), and unnecessary output-token generation when structured deterministic comparison signals suffice in `/admin` and CLI logs.
2. **Also Widen Same-Venue Paraphrased Titles (`<=500 m`, `jaccard < 0.25`, different `Organizer`)**: Rejected after empirical benchmarking. Of 893 such pairs in the catalog (40 sampled), 0/40 reached `P(dup) >= 0.85` and 39/40 were distinct concurrent classes/events at shared venues (`Optus Stadium`, `Fremantle Arts Centre`, `Adrenaline Vault`).
3. **Escalate All `P(enough_info) < 0.50` Pairs Regardless of `P(dup)`**: Rejected after benchmarking. `19/88` pairs had `P(enough_info) < 0.50`, mostly obvious `P(dup) <= 0.10` distinct pairs; escalating them would flood `/admin` with ~500+ low-value reviews.
4. **Single-Pair `gemini-decision-2` (`is_duplicate`) with Asymmetric Thresholds and Widened Fallback/2 km Funnel**: Selected.

## Consequences

- **Widened Deterministic Funnel (`src/activity-deduplicator.js`)**:
  - Retains all [ADR 0010](0010-activity-deduplication-and-source-merging.md) hard gates (same date or weekly weekday, `start_time` within ±60 min, and `hasConflictingActivityLocations` suburb/coordinate exclusion) and classic borderline pairs.
  - Adds **Widened Fallback/2 km** candidates: pairs where either side uses a fallback `Venue` pin or non-fallback coordinates are `<= 2 km` apart, with `jaccard >= 0.45` or `allSmallerContained`. In the 7,864-Activity catalog, this surfaced 1,261 pairs with ~27.5% real missed duplicates (~250–340 projected merges).
- **Decisions API Evaluation & Asymmetric Thresholds (`src/duplicate-activity-reviewer.js`)**:
  - Sends single-pair `POST /v1beta/decisions` requests (bounded concurrency) containing pre-computed deterministic comparison signals (date/weekday match, time delta, canonical `Venue`/distance/fallback flags, `Organizer` match, title Jaccard) plus summarized fields, evaluating a single `noul` (yes/no) question: `is_duplicate`.
  - **Auto-merge (`duplicate`)**: `P(is_duplicate) >= 0.75`.
  - **Auto-distinct (`distinct`)**: `P(is_duplicate) <= 0.20` (writes symmetric `not_duplicate_of`).
  - **Escalate to `/admin` (`Unreviewed Listing`)**: `0.20 < P(is_duplicate) < 0.75` (applied to both classic and widened pairs).
- **Structured Rationale Replacing Free-Text `reason`**:
  - Because `gemini-decision-2` generates 0 output tokens, `duplicate_review.reason` stores a deterministic signal summary (e.g., `76% duplicate · same Venue · 0m apart · different Organizer`) alongside `confidence` (`high`/`medium`/`low` or numeric probability) for `/admin` and CLI logs.
- **Unknown Organizers**:
  - Ticketing sources often name no `Organizer`. Such a Listing is stored with `organizer: null`, and the review is told the `Organizer` is `unknown` rather than different. A stored `Organizer` whose name is the Activity's own title counts as unknown too, because the title used to stand in for a missing one.
