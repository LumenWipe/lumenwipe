#!/usr/bin/env bash
# Starts the API in a built image and checks how its connections to the providers are opened, kept and
# resumed. The servers it asks run in the same container.
# Usage: scripts/check-provider-connections.sh <image>
set -euo pipefail

dir="$(mktemp -d)"
container="$(docker create --network none -e API_KEYS=ci=ci-smoke \
  -e STELLAR_RPC_MAINNET=https://rpc.mainnet.invalid \
  -e PATH_ROUTING_API_MAINNET=https://horizon.mainnet.invalid \
  -e NODE_EXTRA_CA_CERTS=/check/cert.pem "$1" --expose-gc /check/check.mjs)"
trap 'docker rm --force "$container" > /dev/null; rm -rf "$dir"' EXIT

openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 2 \
  -subj /CN=localhost -addext subjectAltName=DNS:localhost \
  -keyout "$dir/key.pem" -out "$dir/cert.pem"
cp "$(dirname "$0")/../apps/api/scripts/check-provider-connections.mjs" "$dir/check.mjs"
# The image's user is not the one that made these files.
chmod 755 "$dir" && chmod 644 "$dir"/*
docker cp --quiet "$dir/." "$container:/check"
docker start --attach "$container"
