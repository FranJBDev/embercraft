#!/bin/sh
set -eu
cd "$(dirname "$0")"
mkdir -p server bot
cd server
echo "eula=true" > eula.txt
cat > server.properties <<'EOF'
online-mode=false
server-port=25565
gamemode=survival
difficulty=normal
spawn-protection=0
enable-command-block=true
view-distance=6
simulation-distance=4
max-players=8
motd=EmberCraft - Francisco y EmberBot
EOF
# Versión viejita y liviana (Java 8, poca RAM) — ideal para jugar tranquilo
VERSION=1.12.2
BUILD=1620
URL="https://fill-data.papermc.io/v1/objects/3a2041807f492dcdc34ebb324a287414946e3e05ec3df6fd03f5b5f7d9afc210/paper-${VERSION}-${BUILD}.jar"
echo "Descargando Paper $VERSION-$BUILD ..."
curl -L -o paper.jar "$URL"
if [ ! -s paper.jar ] || [ "$(stat -c%s paper.jar 2>/dev/null || echo 0)" -lt 1000000 ]; then
  echo "Paper falló (jar inválido)"; exit 1
fi
echo "OK: server/paper.jar listo. Corre ./run-server.sh"
