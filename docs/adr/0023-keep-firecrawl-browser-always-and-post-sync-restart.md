# Keep `firecrawl-local` in `--browser always` Mode with Post-Sync Restarts

Extends [ADR 0011](0011-firecrawl-local-sidecar-and-js-fallback.md) and [ADR 0013](0013-firecrawl-activity-extraction-and-directory-harvesting.md). After live A/B verification on `HPt640` with `firecrawl-local 0.1.1`, MyPlaydex keeps `--browser always` in `deploy/hpt640/systemd/firecrawl-local.service` and reclaims leaked Chromium processes/memory by triggering `firecrawl-local-restart.service` after Firecrawl-dependent syncs finish (in addition to the daily `02:30 AWST` safety-net timer), rather than switching to `--browser auto`.

## Considered Options

1. **Switch `--browser always` to `--browser auto`**: Rejected after empirical testing on `HPt640` across all 15 `Venue` seeds in `src/major-venue-seeds.js`. Only 1 of 15 (`optus-stadium`) triggered `local-browser` under `--browser auto`; the other 14 fell back to static `local-fetch`, losing 19–75% of rendered Markdown on JS-driven calendars (`rac-arena` `-75%`, `crown-perth` `-49%`, `hbf-stadium` `-39%`, `hbf-park` `-38%`, `state-theatre-centre` `-30%`, `hbf-arena` `-19%`) and returning uncollapsed nav/HTML noise on others (`his-majestys-theatre` `+44,057` chars, `subiaco-arts-centre` `+11,591` chars). Moreover, `--browser auto` does not shut down Chromium when idle: once a single JS page launches it, the browser stays resident until process restart, and `firecrawl-local serve` exposes no idle-timeout flag.
2. **Rely Only on the Daily `02:30 AWST` Restart Timer**: Rejected because `myplaydex-organizer-websites.timer` runs every 3 hours; orphaned Chromium pages left behind by `RENDER_FAILED` scrapes can linger and burn CPU/RAM for hours between daily restarts.
3. **Keep `--browser always` + Trigger `firecrawl-local-restart.service` After Syncs**: Selected. `firecrawl-local` already launches Chromium lazily under `--browser always` (verified idle at `19.5 MB` RAM with 0 Chromium processes after 1h 48m uptime before the first scrape), so keeping `--browser always` preserves full extraction fidelity while post-sync restarts cap leak lifetime to a single sync run.

## Consequences

- **Extraction Fidelity Preserved**: `deploy/hpt640/systemd/firecrawl-local.service` remains on `--browser always` so partially-SSR `Venue` and `Organizer` pages are always rendered through Chromium instead of silently dropping JS-loaded listings.
- **Immediate Post-Sync Memory Reclamation**: Firecrawl consumer units (`myplaydex-organizer-websites.service` and `myplaydex-venues.service`) trigger `firecrawl-local-restart.service` on completion; because `firecrawl-local-restart.service` waits until neither Firecrawl-dependent unit (`myplaydex-organizer-websites.service` or `myplaydex-venues.service`) is active/activating/reloading, concurrent Firecrawl jobs are not interrupted (and non-Firecrawl units do not block restarts), and the daily `02:30 AWST` `firecrawl-local-restart.timer` remains as a fallback. When `firecrawl-local` is already healthy with zero Chromium child processes (e.g., cooldown-only venue runs), `firecrawl-local-restart.service` skips the no-op restart.
- **Cleaner Restart Logs**: `firecrawl-local-restart.service` waits briefly before probing `http://127.0.0.1:3002/health` quietly (suppressing spurious `curl: (7)` startup warnings while `Type=simple` is still binding port `3002`) while still failing if the health check never succeeds.
- **Trade-off**: Slightly higher per-page CPU/time during a sync on purely static HTML `Organizer` sites compared to `local-fetch`, accepted to avoid silent under-extraction on JS-rendered calendars until `firecrawl-local` improves its `--browser auto` heuristic and `RENDER_FAILED` page cleanup.

## Verification Data (`HPt640`, `firecrawl-local 0.1.1`, 2026-12-19)

| Venue (`src/major-venue-seeds.js`) | `--browser always` | `--browser auto` | Markdown diff |
|---|---|---|---:|
| `optus-stadium` | `local-browser` (14,859) | `local-browser` (14,859) | `0` |
| `rac-arena` | `local-browser` (16,020) | `local-fetch` (4,056) | `-11,964` (-75%) |
| `crown-perth` | `local-browser` (23,250) | `local-fetch` (11,930) | `-11,320` (-49%) |
| `state-theatre-centre` | `local-browser` (15,798) | `local-fetch` (11,068) | `-4,730` (-30%) |
| `hbf-stadium` | `local-browser` (5,177) | `local-fetch` (3,176) | `-2,001` (-39%) |
| `hbf-park` | `local-browser` (4,928) | `local-fetch` (3,067) | `-1,861` (-38%) |
| `hbf-arena` | `local-browser` (4,149) | `local-fetch` (3,360) | `-789` (-19%) |
| `pcec` | `local-browser` (16,493) | `local-fetch` (16,264) | `-229` |
| `the-rechabite` | `local-browser` (10,131) | `local-fetch` (10,110) | `-21` |
| `fremantle-arts-centre` | `local-browser` (2,521) | `local-fetch` (2,504) | `-17` |
| `mandurah-pac` | `local-browser` (9,498) | `local-fetch` (9,498) | `0` |
| `astor-theatre` | `local-browser` (24,055) | `local-fetch` (24,055) | `0` |
| `perth-concert-hall` | `local-browser` (10,724) | `local-fetch` (11,436) | `+712` |
| `subiaco-arts-centre` | `local-browser` (19,283) | `local-fetch` (30,874) | `+11,591` |
| `his-majestys-theatre` | `local-browser` (18,763) | `local-fetch` (62,820) | `+44,057` |
