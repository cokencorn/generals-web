#!/usr/bin/env bash
# Updates a self-hosted asset CDN from the private asset repository (generals-cdn).
#
# Runs on the game server. From a maintainer machine whose SSH agent holds a GitHub key with access
# to the asset repo (no GitHub credentials are stored on the server):
#
#   ssh -A root@<host> /srv/generals-web/app/tools/deploy/update-cdn.sh
#
# Pulls the asset repo into $GW_ROOT/assets, then rebuilds the content-hashed set in $GW_ROOT/cdn
# (publish.ts --static). Unchanged files are kept, new ones added, and asset-manifest.json is written
# last, so players switch to the new set on their next page load. Game servers re-read the map list
# within a minute; no restart is needed.
set -euo pipefail
ROOT="${GW_ROOT:-/srv/generals-web}"
RUN_AS="${GW_USER:-gw}"

echo "== pulling assets"
git -C "$ROOT/assets" pull --ff-only
git -C "$ROOT/assets" log --oneline -1

echo "== rebuilding $ROOT/cdn"
sudo -u "$RUN_AS" env GW_ASSETS="$ROOT/assets" node "$ROOT/app/tools/deploy/publish.ts" --static --out "$ROOT/cdn" | tail -4
chmod 755 "$ROOT" "$ROOT/cdn"
echo "== done"
