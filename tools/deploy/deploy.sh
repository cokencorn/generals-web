#!/usr/bin/env bash
# Deploys the game server code to a host set up like the project's own (see README, "Self-hosting").
#
#   tools/deploy/deploy.sh [root@host] [git-ref]      (defaults: the project host, origin/main)
#
# Uploads the ref, installs and builds it beside the running copy, then swaps it in, reloads Caddy and
# restarts the game server. Running matches end on restart. The previous copy is kept in app.old:
#   ssh root@host 'cd /srv/generals-web && mv app app.bad && mv app.old app && systemctl restart generals-web'
set -euo pipefail
HOST="${1:-root@77.216.239.188}"
REF="${2:-origin/main}"
ROOT=/srv/generals-web
cd "$(git rev-parse --show-toplevel)"
git fetch -q origin
echo "== deploying $(git log --oneline -1 "$REF") to $HOST"

ssh "$HOST" "rm -rf $ROOT/app.new && mkdir -p $ROOT/app.new"
git archive --format=tar "$REF" | ssh "$HOST" "tar -x -C $ROOT/app.new"

ssh "$HOST" ROOT="$ROOT" bash -s <<'REMOTE'
set -euo pipefail
cd "$ROOT/app.new"
echo "== installing and building"
npm ci --no-audit --no-fund --loglevel=error
npm run build >/dev/null
chown -R gw:gw "$ROOT/app.new"
rm -rf "$ROOT/app.old"
mv "$ROOT/app" "$ROOT/app.old"
mv "$ROOT/app.new" "$ROOT/app"
echo "== reloading caddy, restarting the game server"
mkdir -p /etc/caddy/conf.d
cp "$ROOT/app/tools/deploy/Caddyfile" /etc/caddy/Caddyfile
systemctl reload caddy
systemctl restart generals-web
sleep 3
systemctl is-active generals-web
journalctl -u generals-web --no-pager -n 20 | grep "server on" | tail -1
REMOTE
echo "== done"
