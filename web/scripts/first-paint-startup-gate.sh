#!/usr/bin/env bash
set -euo pipefail
[ "$#" = 4 ] && [ "$1" = --reh ] && [ "$3" = --expect ] && [ "$4" = 44 ] || {
  echo 'Usage: web/scripts/first-paint-startup-gate.sh --reh <#1173 rehearsal dir> --expect 44' >&2
  exit 2
}
exec node "$(cd "$(dirname "$0")" && pwd)/first-paint-eligibility.ts" --startup-rehearsal "$2"
