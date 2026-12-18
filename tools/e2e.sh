#!/bin/sh
# Run the live morning-experience test. Needs an enrolled OKATI_HOME and the
# admin key in .env to clear a site's shared index so learning starts cold.
#   OKATI_HOME=<enrolled home> tools/e2e.sh <site> <query>
set -e
cd "$(dirname "$0")/.."
[ -f .env ] && . ./.env
SITE="${1:-npmjs.com}"; QUERY="${2:-express}"
: "${OKATI_HOME:?set OKATI_HOME to an enrolled home}"
: "${OKATI_API:=https://okati-api.sgunturi.workers.dev}"
export OKATI_API
rm -f "$OKATI_HOME/db/$SITE.json" 2>/dev/null || true
OKATI_E2E=1 OKATI_E2E_SITE="$SITE" OKATI_E2E_QUERY="$QUERY" node --test tests/e2e-experience.mjs
