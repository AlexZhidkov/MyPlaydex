#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SYSTEMD_SRC_DIR="$SCRIPT_DIR/systemd"
SYSTEMD_USER_DIR="$HOME/.config/systemd/user"

mkdir -p "$SYSTEMD_USER_DIR"

ln -sfn "$SYSTEMD_SRC_DIR/myplaydex-crawler-harness.service" "$SYSTEMD_USER_DIR/myplaydex-crawler-harness.service"
ln -sfn "$SYSTEMD_SRC_DIR/myplaydex-crawler-harness.timer" "$SYSTEMD_USER_DIR/myplaydex-crawler-harness.timer"

systemctl --user daemon-reload
systemctl --user enable --now myplaydex-crawler-harness.timer

echo "Installed symlinks in $SYSTEMD_USER_DIR:"
ls -l "$SYSTEMD_USER_DIR/myplaydex-crawler-harness.service" "$SYSTEMD_USER_DIR/myplaydex-crawler-harness.timer"
systemctl --user status myplaydex-crawler-harness.timer --no-pager || true
