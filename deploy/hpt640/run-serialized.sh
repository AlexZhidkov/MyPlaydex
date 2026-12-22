#!/usr/bin/env bash
set -euo pipefail

LOCK_FILE="${XDG_RUNTIME_DIR:-/tmp}/myplaydex-sync.lock"
WAIT_TIMEOUT=""
RUN_TIMEOUT=""
POST_RUN=""
POST_RUN_TIMEOUT=120

usage() {
  cat <<'EOF' >&2
Usage: run-serialized.sh [--lock-file PATH] [--wait-timeout SEC] [--run-timeout SEC] [--post-run PATH] [--post-run-timeout SEC] -- <command...>
EOF
}

while (($# > 0)); do
  case "$1" in
    --lock-file)
      LOCK_FILE="$2"
      shift 2
      ;;
    --wait-timeout)
      WAIT_TIMEOUT="$2"
      shift 2
      ;;
    --run-timeout)
      RUN_TIMEOUT="$2"
      shift 2
      ;;
    --post-run)
      POST_RUN="$2"
      shift 2
      ;;
    --post-run-timeout)
      POST_RUN_TIMEOUT="$2"
      shift 2
      ;;
    --)
      shift
      break
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "[run-serialized] Unknown option: $1" >&2
      usage
      exit 2
      ;;
  esac
done

if (($# == 0)); then
  echo "[run-serialized] Missing command after --" >&2
  usage
  exit 2
fi

mkdir -p "$(dirname "$LOCK_FILE")"
exec 9>"$LOCK_FILE"

if [[ -n "$WAIT_TIMEOUT" ]]; then
  if ! flock -w "$WAIT_TIMEOUT" 9; then
    echo "[run-serialized] Timed out after ${WAIT_TIMEOUT}s waiting for $LOCK_FILE" >&2
    exit 75
  fi
else
  flock 9
fi

cmd_status=0
set +e
if [[ -n "$RUN_TIMEOUT" ]]; then
  timeout --signal=TERM --kill-after=30s "$RUN_TIMEOUT" "$@" 9>&-
  cmd_status=$?
else
  "$@" 9>&-
  cmd_status=$?
fi
set -e

if [[ -n "$POST_RUN" ]]; then
  if ! timeout --signal=TERM --kill-after=15s "$POST_RUN_TIMEOUT" "$POST_RUN" 9>&-; then
    echo "[run-serialized] Warning: post-run hook failed ($POST_RUN); continuing with command exit status $cmd_status" >&2
  fi
fi

exit "$cmd_status"
