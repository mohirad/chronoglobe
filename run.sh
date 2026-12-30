#!/usr/bin/env bash
# One-command local run: downloads the border data on first run, then serves
# the app on http://localhost:8090 and opens it. Ctrl+C stops the server.
set -euo pipefail
cd "$(dirname "$0")"

if [ ! -f data/basemaps/index.json ]; then
  echo "==> downloading historical border data (first run only, ~80 MB)"
  python3 scripts/fetch_basemaps.py
fi

if [ ! -f data/basemaps/overlaps.json ]; then
  echo "==> finding overlapping shapes (one-time, about a minute)"
  python3 scripts/overlaps.py > /dev/null
fi

if [ ! -f data/cliopatria/index.json ]; then
  echo "==> downloading year-by-year border data (first run only, ~50 MB)"
  python3 scripts/fetch_cliopatria.py
fi

PORT="${PORT:-8090}"
echo "==> ChronoGlobe at http://localhost:$PORT  (Ctrl+C to stop)"
(sleep 1 && open "http://localhost:$PORT") &
python3 -m http.server "$PORT"
