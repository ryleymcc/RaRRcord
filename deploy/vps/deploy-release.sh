#!/bin/sh
set -eu
# Run from the VPS checkout after its existing fetch/checkout and validation.
target=${1:?Specify the validated Git commit}
test "$(git rev-parse HEAD)" = "$target"
image=rarrcord:vps-local-auth
rollback=rarrcord:vps-previous
previous=$(docker inspect --format '{{.Image}}' rarrcord 2>/dev/null || true)
previous_commit=$(docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' rarrcord 2>/dev/null |
  sed -n 's/^RARRCORD_COMMIT=//p' || true)
if [ -n "$previous" ]; then docker image tag "$previous" "$rollback"; fi
export RARRCORD_COMMIT="$target"
docker compose -f compose.rarrcord.yml build rarrcord
if docker compose -f compose.rarrcord.yml up -d --wait --no-build rarrcord; then exit 0; fi
if [ -n "$previous" ]; then
  docker image tag "$rollback" "$image"
  export RARRCORD_COMMIT="$previous_commit"
  export RARRCORD_LEGACY_HEALTHCHECK=1
  docker compose -f compose.rarrcord.yml up -d --wait --no-build rarrcord
fi
exit 1
