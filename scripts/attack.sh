#!/usr/bin/env bash
# Usage: API_URL=http://localhost:8080 API_KEY=gk_test_... ./scripts/attack.sh [requests] [route]
# Fires a burst from one IP against one route so rollups, the live view and alerts have something to show.
set -euo pipefail
N="${1:-300}"; ROUTE="${2:-/api/login}"
: "${API_KEY:?API_KEY required}"; URL="${API_URL:-http://localhost:8080}"
for i in $(seq 1 "$N"); do
  curl -s -o /dev/null -w "%{http_code}\n" -X POST "$URL/v1/check" \
    -H "authorization: Bearer $API_KEY" -H 'content-type: application/json' \
    -d "{\"subject\":{\"type\":\"ip\",\"value\":\"203.0.113.9\"},\"route\":\"$ROUTE\",\"method\":\"POST\"}" &
  (( i % 50 == 0 )) && wait
done | sort | uniq -c
wait
