# Public Stateless MCP Discovery Server on Cloud Run

status: accepted

To let external AI assistants query published MyPlaydex Listings without duplicating geospatial/expiration logic or maintaining session state, we are adding a public, read-only, stateless Streamable HTTP MCP server in plain ES2022 Node.js (`src/mcp/`) deployed to Cloud Run behind a Firebase Hosting `/mcp` rewrite (`https://myplaydex.web.app/mcp`).

## Considered Options

1. **Local `stdio`-only MCP server**: Rejected because external web/desktop AI clients would require local Node setup; we want a single hosted URL anyone can connect to.
2. **Firebase Cloud Functions v2 (`onRequest`)**: Rejected in favor of a plain Cloud Run container so the server stays standard Node.js ESM with no Functions packaging scaffolding while still scaling to zero in the `myplaydex` GCP project.
3. **Separate Python/TypeScript MCP service**: Rejected because reusing `public/shared/discovery-engine.js`, `public/shared/listing-domain.js`, and `public/shared/perth-suburbs.js` in ES2022 Node.js eliminates duplicate Haversine ranking, suburb resolution, and AWST expiration logic with zero build step.
4. **Live Firestore query per tool call**: Rejected because Firestore cannot combine Haversine distance sorting with multi-facet filtering in a single query; without an in-memory cache, every MCP tool call would re-read an entire collection.

## Consequences

- **Stateless Streamable HTTP (`POST /mcp`)**: No sticky sessions or server-side session store; each request is self-contained.
- **10-Minute In-Memory TTL Cache**: Each Cloud Run instance lazily caches `/activities`, `/organizers`, and `/venues` in memory for 10 minutes. Admin edits or new crawls can take up to 10 minutes to appear on warm instances.
- **Public Read-Only Boundary**: Exposes 4 tools (`search_activities`, `search_organizers`, `search_venues`, `get_listing`) with no authentication, matching the public discovery feed (including Unverified and Unreviewed Listings) while stripping internal/admin fields (`raw_source_url`, `curated_fields`).
- **v1 Scope**: Tools only (no MCP Resources or Prompts); defaults `region_id` to `"perth"` (with optional override) and accepts Perth suburb/postcode or lat/lng coordinates.
