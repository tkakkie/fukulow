#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
exec mise exec node@26.13.1 -- node run.ts "$@"
