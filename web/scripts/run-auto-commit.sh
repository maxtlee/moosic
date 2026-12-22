#!/usr/bin/env bash
# Use the same .env and interpreter as the Moosic web service.
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ -f .env ]]; then
  set -a
  # shellcheck disable=SC1091
  source .env
  set +a
fi
exec .venv/bin/python ../auto_commit.py --execute
