# Deploying the MyPlaydex MCP Server to Cloud Run + Firebase Hosting

The public stateless Streamable HTTP MCP server (`src/mcp/`) is packaged via `Dockerfile` for Cloud Run (`myplaydex-mcp` in `australia-southeast1`) and exposed at `https://myplaydex.web.app/mcp` via the `/mcp` rewrite in `firebase.json`.

## Prerequisites

- Google Cloud CLI (`gcloud`) authenticated with access to the `myplaydex` project
- Cloud Run Admin, Artifact Registry, and Cloud Build APIs enabled on `myplaydex`
- Firebase CLI (`firebase-tools`) authenticated for `myplaydex`

## 1. Deploy the Cloud Run service

```bash
npm run deploy:mcp
```

This runs:

```bash
gcloud run deploy myplaydex-mcp \
  --source . \
  --project myplaydex \
  --region australia-southeast1 \
  --platform managed \
  --allow-unauthenticated \
  --port 8080
```

Cloud Run builds `Dockerfile` with `npm ci --omit=dev`, binds `PORT` (default `8080`), serves `GET /health` and `POST /mcp`, and shuts down gracefully on `SIGTERM`/`SIGINT`.

## 2. Deploy Firebase Hosting

```bash
npm run deploy:hosting
```

`firebase.json` rewrites `/mcp` to the `myplaydex-mcp` Cloud Run service in `australia-southeast1` before the `**` SPA fallback rewrite.

## 3. Verify the live endpoint

Health check (directly against the Cloud Run service URL):

```bash
curl -sSf https://<cloud-run-service-url>/health
```

Stateless MCP `initialize` via Firebase Hosting:

```bash
curl -sSf -X POST https://myplaydex.web.app/mcp \
  -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"curl-check","version":"1.0.0"}}}'
```
