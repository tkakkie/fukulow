#!/usr/bin/env bash
set -euo pipefail
# Installed root-owned as /usr/local/sbin/fukulow-drop-caches (README). It takes no arguments, so a
# sudoers entry naming only its path matches under sudo-rs, which compares arguments word by word (#1394).
[[ $# -eq 0 ]] || { echo "usage: fukulow-drop-caches (no arguments)" >&2; exit 2; }
sync
echo 3 > /proc/sys/vm/drop_caches
