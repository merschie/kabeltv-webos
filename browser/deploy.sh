#!/bin/sh
# Baut das Image auf dem Unraid-Server aus dem aktuellen Stand im Arbeitsordner und startet den Container neu.
# Unraid hat kein "docker compose", deshalb docker run mit denselben Einstellungen wie docker-compose.yml.
#   browser/deploy.sh [ssh-ziel]
set -eu

TARGET="${1:-root@192.168.177.80}"
KEY="${SSH_KEY:-$HOME/.ssh/id_ed25519_unraid}"
APPDATA=/mnt/user/appdata/kabelbox-tv
HOST_PORT=8095

cd "$(dirname "$0")/.."

tar -cf - .dockerignore browser/Dockerfile browser/package.json browser/package-lock.json browser/server.js \
    browser/public service/epg.js webos-app/logos webos-app/js/logos.js branding |
  ssh -i "$KEY" "$TARGET" docker build -q -f browser/Dockerfile -t kabelbox-tv:latest -

ssh -i "$KEY" "$TARGET" "
  mkdir -p $APPDATA
  docker rm -f kabelbox-tv >/dev/null 2>&1 || true
  docker run -d --name kabelbox-tv --restart unless-stopped --network host \
    -e FRITZBOX_HOST=192.168.177.1 -e PORT=$HOST_PORT -e MAX_STREAMS=3 \
    -v $APPDATA:/data --tmpfs /tmp/kabelbox-hls:size=512m \
    kabelbox-tv:latest
"
echo "http://${TARGET#*@}:$HOST_PORT"
