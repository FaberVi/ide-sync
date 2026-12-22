#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$root"

if [[ ! -d node_modules ]]; then
  pnpm install --frozen-lockfile
fi

pnpm run package
