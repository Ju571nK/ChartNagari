#!/usr/bin/env bash
# Pull the newest published ChartNagari image and restart the server container
# only when the image changed. Meant for the systemd timer in
# deploy/aws-personal/systemd/, but safe to run by hand.
#
# Usage:
#   export CHARTNAGARI_ROOT=/opt/chartnagari   # optional; defaults to this checkout
#   ./scripts/aws-personal/update.sh
#
# Image tag: CHARTNAGARI_IMAGE_TAG in deploy/aws-personal/.env (default "main").
# Nothing here builds, opens a port or needs a credential for a public image.

set -euo pipefail

ROOT="${CHARTNAGARI_ROOT:-}"
if [[ -z "${ROOT}" ]]; then
  ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
fi

COMPOSE_FILE="${COMPOSE_FILE:-${ROOT}/deploy/aws-personal/docker-compose.ghcr.yml}"
SERVICE="${CHARTNAGARI_SERVICE:-server}"

if [[ ! -f "${ROOT}/config/settings.yaml" ]]; then
  echo "missing ${ROOT}/config/settings.yaml; refusing to start without host settings" >&2
  exit 1
fi

compose() { docker compose -f "${COMPOSE_FILE}" "$@"; }

image="$(compose config --images "${SERVICE}")"
before="$(docker image inspect --format '{{.Id}}' "${image}" 2>/dev/null || true)"

compose pull --quiet "${SERVICE}"

after="$(docker image inspect --format '{{.Id}}' "${image}")"
running="$(docker inspect --format '{{.Image}}' "$(compose ps -q "${SERVICE}" 2>/dev/null)" 2>/dev/null || true)"

if [[ "${after}" == "${running}" ]]; then
  echo "${image} is current (${after:7:12}); nothing to do"
  exit 0
fi

echo "updating ${SERVICE}: ${before:7:12} -> ${after:7:12} (${image})"
# --wait blocks until the healthcheck passes, so a broken image fails this run
# and shows up in `systemctl status chartnagari-update`.
compose up -d --wait "${SERVICE}"

# Remove superseded ChartNagari images only (dangling, from this repository).
docker image prune -f \
  --filter "label=org.opencontainers.image.source=https://github.com/Ju571nK/ChartNagari" >/dev/null || true

echo "updated ${SERVICE} to ${after:7:12}"
