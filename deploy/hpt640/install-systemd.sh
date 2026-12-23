#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SYSTEMD_SRC_DIR="$SCRIPT_DIR/systemd"
SYSTEMD_USER_DIR="$HOME/.config/systemd/user"

mkdir -p "$SYSTEMD_USER_DIR"

shopt -s nullglob
unit_files=("$SYSTEMD_SRC_DIR"/*.service "$SYSTEMD_SRC_DIR"/*.timer)
if ((${#unit_files[@]} == 0)); then
  echo "No unit files found in $SYSTEMD_SRC_DIR" >&2
  exit 1
fi

# Disable and remove stale symlinks managed by this directory whose source units were deleted.
removed_units=()
for dest in "$SYSTEMD_USER_DIR"/*.service "$SYSTEMD_USER_DIR"/*.timer; do
  if [[ -L "$dest" ]]; then
    target="$(readlink "$dest" || true)"
    if [[ "$target" == "$SYSTEMD_SRC_DIR"/* && ! -e "$target" ]]; then
      unit="$(basename "$dest")"
      systemctl --user disable --now "$unit" || true
      rm -f "$dest" "$SYSTEMD_USER_DIR"/*.wants/"$unit"
      removed_units+=("$unit")
    fi
  fi
done

enable_units=()
timer_units=()
installed_links=()
for src in "${unit_files[@]}"; do
  unit="$(basename "$src")"
  dest="$SYSTEMD_USER_DIR/$unit"
  ln -sfn "$src" "$dest"
  installed_links+=("$dest")
  if grep -q '^\[Install\]' "$src"; then
    enable_units+=("$unit")
    if [[ "$unit" == *.timer ]]; then
      timer_units+=("$unit")
    fi
  fi
done

systemctl --user daemon-reload
if ((${#removed_units[@]} > 0)); then
  systemctl --user reset-failed "${removed_units[@]}" || true
fi
if ((${#enable_units[@]} > 0)); then
  systemctl --user enable --now "${enable_units[@]}"
fi
if ((${#timer_units[@]} > 0)); then
  systemctl --user restart "${timer_units[@]}"
fi

if ((${#removed_units[@]} > 0)); then
  echo "Removed stale units from $SYSTEMD_USER_DIR: ${removed_units[*]}"
fi
echo "Installed symlinks in $SYSTEMD_USER_DIR:"
ls -l "${installed_links[@]}"
if ((${#enable_units[@]} > 0)); then
  systemctl --user list-units --all --no-pager "${enable_units[@]}" || true
fi
if ((${#timer_units[@]} > 0)); then
  systemctl --user list-timers --all --no-pager "${timer_units[@]}" || true
fi
