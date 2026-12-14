#!/bin/sh
# Assemble the static site into dist/ (what Cloudflare Pages serves).
set -eu
cd "$(dirname "$0")/.."
test -f data/summary.json || { echo "data/ missing: run python fetch.py && node scripts/precompute.mjs" >&2; exit 1; }
test -f data/backtests/index.json || { echo "data/backtests missing: run node scripts/precompute.mjs" >&2; exit 1; }
rm -rf dist
mkdir -p dist/data
cp index.html app.js style.css series.yaml valuation.yaml dist/
cp -R engine vendor scenarios dist/
cp -R data/series data/backtests dist/data/
cp data/cards.json data/summary.json data/correlation.json dist/data/
cat > dist/_headers <<'H'
/data/*
  Cache-Control: public, max-age=0, must-revalidate
/vendor/*
  Cache-Control: public, max-age=604800
H
echo "dist/ ready: $(du -sh dist | cut -f1)"
