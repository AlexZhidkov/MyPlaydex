#!/usr/bin/env bash
set -euo pipefail

SYSTEMCTL_BIN="${SYSTEMCTL_BIN:-systemctl}"
PGREP_BIN="${PGREP_BIN:-pgrep}"
CURL_BIN="${CURL_BIN:-curl}"
SLEEP_BIN="${SLEEP_BIN:-sleep}"
FIRECRAWL_SERVICE="${FIRECRAWL_SERVICE:-firecrawl-local.service}"
FIRECRAWL_HEALTH_URL="${FIRECRAWL_HEALTH_URL:-http://127.0.0.1:3002/health}"
FIRECRAWL_HEALTH_RETRIES="${FIRECRAWL_HEALTH_RETRIES:-15}"
FIRECRAWL_INITIAL_WAIT_SEC="${FIRECRAWL_INITIAL_WAIT_SEC:-2}"
FIRECRAWL_RETRY_INTERVAL_SEC="${FIRECRAWL_RETRY_INTERVAL_SEC:-1}"

main_pid="$("$SYSTEMCTL_BIN" --user show -p MainPID --value "$FIRECRAWL_SERVICE" 2>/dev/null || true)"
is_active="$("$SYSTEMCTL_BIN" --user is-active "$FIRECRAWL_SERVICE" 2>/dev/null || true)"

if [[ "$is_active" == "active" ]] \
  && [[ -n "$main_pid" ]] \
  && [[ "$main_pid" != "0" ]] \
  && ! "$PGREP_BIN" -P "$main_pid" >/dev/null 2>&1 \
  && "$CURL_BIN" -fs --max-time 5 "$FIRECRAWL_HEALTH_URL" >/dev/null 2>&1; then
  echo "firecrawl-local is already idle with no browser processes; skipping restart"
  exit 0
fi

"$SYSTEMCTL_BIN" --user restart "$FIRECRAWL_SERVICE"
"$SLEEP_BIN" "$FIRECRAWL_INITIAL_WAIT_SEC"

for ((i = 1; i <= FIRECRAWL_HEALTH_RETRIES; i++)); do
  if "$CURL_BIN" -fs --max-time 5 "$FIRECRAWL_HEALTH_URL" >/dev/null 2>&1; then
    exit 0
  fi
  "$SLEEP_BIN" "$FIRECRAWL_RETRY_INTERVAL_SEC"
done

echo "firecrawl-local health check failed after restart" >&2
exit 1
