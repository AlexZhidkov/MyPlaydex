#!/usr/bin/env bash
set -euo pipefail

SYSTEMCTL_BIN="${SYSTEMCTL_BIN:-systemctl}"
SLEEP_BIN="${SLEEP_BIN:-sleep}"
RETRY_DELAY_SEC=60
MAX_ATTEMPTS=2

usage() {
  cat <<'EOF' >&2
Usage: run-nightly.sh [--retry-delay SEC] [--max-attempts N]
EOF
}

while (($# > 0)); do
  case "$1" in
    --retry-delay)
      RETRY_DELAY_SEC="$2"
      shift 2
      ;;
    --max-attempts)
      MAX_ATTEMPTS="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "[run-nightly] Unknown option: $1" >&2
      usage
      exit 2
      ;;
  esac
done

NIGHTLY_UNITS=(
  myplaydex-local-councils.service
  myplaydex-dlgsc.service
  myplaydex-venues.service
  myplaydex-crawler-harness.service
  myplaydex-dedupe.service
)

failed_units=()

for unit in "${NIGHTLY_UNITS[@]}"; do
  attempt=1
  succeeded=0

  while ((attempt <= MAX_ATTEMPTS)); do
    echo "[run-nightly] Starting $unit (attempt $attempt/$MAX_ATTEMPTS)"
    if "$SYSTEMCTL_BIN" --user start "$unit"; then
      echo "[run-nightly] Completed $unit"
      succeeded=1
      break
    fi

    echo "[run-nightly] Failed $unit on attempt $attempt/$MAX_ATTEMPTS" >&2
    if ((attempt < MAX_ATTEMPTS)) && ((RETRY_DELAY_SEC > 0)); then
      echo "[run-nightly] Retrying $unit in ${RETRY_DELAY_SEC}s" >&2
      "$SLEEP_BIN" "$RETRY_DELAY_SEC"
    fi
    attempt=$((attempt + 1))
  done

  if ((succeeded == 0)); then
    failed_units+=("$unit")
  fi
done

if ((${#failed_units[@]} > 0)); then
  echo "[run-nightly] Nightly pipeline finished with failed units: ${failed_units[*]}" >&2
  exit 1
fi

echo "[run-nightly] Nightly pipeline completed successfully"
