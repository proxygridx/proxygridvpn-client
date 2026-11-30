#!/usr/bin/env bash
# Copyright 2026 ProxyGrid
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#      http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.

# Publishes a signed ProxyGridVPN update manifest to proxygrid.net, only after verifying it.
# Run locally by the release coordinator AFTER the GitHub release is published. Uses your own AWS
# credentials (AWS_PROFILE); nothing here is run by CI, and no credentials live in this repo.
#
#   scripts/updates/publish-manifest.sh proxygridvpn-v1.0.0-beta.4 [beta|stable ...]
#
# Steps: download <channel>.json + .sig from the published release, verify the signature with the
# public keys in this repo, re-download every installer it lists from the public release and check
# size + SHA-256, upload to s3://$BUCKET/$PREFIX, then fetch both back from proxygrid.net and
# verify again. Any failure stops before (or right after) the upload.
#
# Never publish a latest.yml under proxygrid.net/vpn/download/windows/: 1.0.0-beta.3 (electron-updater)
# would download and install it on quit with no signature check.

set -euo pipefail

TAG="${1:?usage: publish-manifest.sh <tag> [channel ...]}"
shift || true
CHANNELS=("$@")
REPO="${REPO:-proxygridx/proxygridvpn-client}"
BUCKET="${BUCKET:-proxygrid-frontend-prod}"
PREFIX="${PREFIX:-dl/updates/vpn}"
SITE="${SITE:-https://proxygrid.net}"
VERSION="${TAG#proxygridvpn-v}"
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"

if [ ${#CHANNELS[@]} -eq 0 ]; then
  if [[ "$VERSION" == *-* ]]; then CHANNELS=(beta); else CHANNELS=(stable beta); fi
fi

if [ "$(gh release view "$TAG" --repo "$REPO" --json isDraft -q .isDraft)" != "false" ]; then
  echo "publish-manifest: $TAG is not a published release; publish it first." >&2
  exit 1
fi

WORK="$(mktemp -d "${TMPDIR:-/tmp}/pg-manifest.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

for ch in "${CHANNELS[@]}"; do
  echo "== $ch"
  gh release download "$TAG" --repo "$REPO" --dir "$WORK/$ch" --pattern "$ch.json" --pattern "$ch.json.sig"
  node "$ROOT/scripts/updates/verify-manifest.mjs" "$WORK/$ch/$ch.json" "$WORK/$ch/$ch.json.sig" \
    --channel "$ch" --version "$VERSION" --check-assets
done

for ch in "${CHANNELS[@]}"; do
  aws s3 cp "$WORK/$ch/$ch.json" "s3://$BUCKET/$PREFIX/$ch.json" \
    --content-type application/json --cache-control "public, max-age=300"
  aws s3 cp "$WORK/$ch/$ch.json.sig" "s3://$BUCKET/$PREFIX/$ch.json.sig" \
    --content-type text/plain --cache-control "public, max-age=300"
done

if [ -n "${CLOUDFRONT_DISTRIBUTION_ID:-}" ]; then
  aws cloudfront create-invalidation --distribution-id "$CLOUDFRONT_DISTRIBUTION_ID" \
    --paths "/$PREFIX/*" >/dev/null
  echo "CloudFront invalidation requested for /$PREFIX/*"
else
  echo "(No CLOUDFRONT_DISTRIBUTION_ID: the served copy can be up to 5 minutes old.)"
fi

# Read back what users will get. Retry for the cache window if no invalidation was requested.
for ch in "${CHANNELS[@]}"; do
  for attempt in $(seq 1 12); do
    curl -fsS "$SITE/$PREFIX/$ch.json" -o "$WORK/served.json" && \
      curl -fsS "$SITE/$PREFIX/$ch.json.sig" -o "$WORK/served.json.sig" && \
      cmp -s "$WORK/served.json" "$WORK/$ch/$ch.json" && break
    [ "$attempt" = 12 ] && { echo "publish-manifest: $SITE/$PREFIX/$ch.json does not match yet." >&2; exit 1; }
    sleep 30
  done
  node "$ROOT/scripts/updates/verify-manifest.mjs" "$WORK/served.json" "$WORK/served.json.sig" \
    --channel "$ch" --version "$VERSION"
  echo "published: $SITE/$PREFIX/$ch.json"
done
