#!/usr/bin/env bash
set -euo pipefail

# Queries Cloudflare's DEX "WARP change events" API to see what toggle on/off (and config
# change) events look like for your account, used to sanity-check retention window, whether
# DEX is enabled/licensed, and whether your token has permission, before building anything
# against it.
#
# Usage:
#   CF_API_TOKEN=... CF_ACCOUNT_ID=... ./query-warp-change-events.sh [FROM] [TO] [TOGGLE]
#
#   FROM     RFC3339 start timestamp (default: 7 days ago)
#   TO       RFC3339 end timestamp (default: now)
#   TOGGLE   "on" or "off" to filter one direction (default: both, via type=toggle only)
#
# Examples:
#   CF_API_TOKEN=... CF_ACCOUNT_ID=... ./query-warp-change-events.sh
#   CF_API_TOKEN=... CF_ACCOUNT_ID=... ./query-warp-change-events.sh 2026-01-24T00:00:00Z 2026-07-24T00:00:00Z
#   CF_API_TOKEN=... CF_ACCOUNT_ID=... ./query-warp-change-events.sh "" "" off

: "${CF_API_TOKEN:?Set CF_API_TOKEN to a Cloudflare API token (Zero Trust / DEX read access)}"
: "${CF_ACCOUNT_ID:?Set CF_ACCOUNT_ID to your Cloudflare account ID}"

FROM="${1:-$(date -u -d '7 days ago' +%Y-%m-%dT%H:%M:%SZ)}"
TO="${2:-$(date -u +%Y-%m-%dT%H:%M:%SZ)}"
TOGGLE="${3:-}"

ARGS=(
	-sS -G "https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT_ID}/dex/warp-change-events"
	-H "Authorization: Bearer ${CF_API_TOKEN}"
	--data-urlencode "page=1"
	--data-urlencode "per_page=50"
	--data-urlencode "from=${FROM}"
	--data-urlencode "to=${TO}"
	--data-urlencode "type=toggle"
)

if [[ -n "${TOGGLE}" ]]; then
	ARGS+=(--data-urlencode "toggle=${TOGGLE}")
fi

echo "Querying warp-change-events: ${FROM} -> ${TO}${TOGGLE:+ (toggle=${TOGGLE})}" >&2

curl "${ARGS[@]}" | (command -v jq >/dev/null 2>&1 && jq . || cat)
