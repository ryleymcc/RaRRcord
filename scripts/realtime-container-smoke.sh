#!/usr/bin/env bash
set -euo pipefail
image=${1:-rarrcord:websocket-test}
directory=$(mktemp -d)
container=""
cleanup() {
  if [[ -n "$container" ]]; then docker rm -f "$container" >/dev/null 2>&1 || true; fi
  rm -f "$directory/dev.vars"
  rmdir "$directory"
}
trap cleanup EXIT
owner_code="isolated-container-owner-code"
printf '%s\n' \
  "RARRCORD_OWNER_CODE=$owner_code" \
  "RARRCORD_REGISTRATION_CODE=isolated-container-register-code" > "$directory/dev.vars"
chmod 644 "$directory/dev.vars"
container=$(docker run -d -p 127.0.0.1::3000 --mount "type=bind,source=$directory/dev.vars,target=/app/dist/server/.dev.vars,readonly" "$image")
binding=$(docker port "$container" 3000/tcp)
RARRCORD_SMOKE_BASE="http://$binding" \
RARRCORD_SMOKE_ORIGIN="https://rarrcord.api1.ca" \
RARRCORD_EXPECTED_RELEASE="$(node deploy/vps/release-id.mjs)" \
RARRCORD_SMOKE_OWNER_CODE="$owner_code" \
node scripts/realtime-smoke.mjs || { docker logs "$container"; exit 1; }
