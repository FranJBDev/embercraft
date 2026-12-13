#!/bin/sh
# EmberCraft — instalador para una PC nueva (Linux). Idempotente.
# Uso: ./install.sh
# Requisitos: git, curl, Java (8 para Paper 1.16.5), Node >= 18, npm, systemd --user.
set -eu
ROOT="$(cd "$(dirname "$0")" && pwd)"
cd "$ROOT"
echo "== EmberCraft install en: $ROOT =="

fail() { echo "ERROR: $*" >&2; exit 1; }
command -v node >/dev/null 2>&1 || fail "Falta Node.js (>=18). Instálalo y reintenta."
command -v npm >/dev/null 2>&1 || fail "Falta npm."
command -v curl >/dev/null 2>&1 || fail "Falta curl."

# Java para Paper: prefiere JDK/JRE 8, si no usa el java del PATH (Paper 1.16.5 corre en 8+).
JAVA_BIN=""
for c in /usr/lib/jvm/java-8-openjdk-amd64/jre/bin/java /usr/lib/jvm/java-8-openjdk-amd64/bin/java "$(command -v java || true)"; do
  if [ -n "$c" ] && [ -x "$c" ]; then JAVA_BIN="$c"; break; fi
done
[ -n "$JAVA_BIN" ] || fail "Falta Java. Instala OpenJDK 8 (y 17 si tu cliente lo pide): sudo apt install openjdk-8-jre-headless openjdk-17-jre-headless"
echo "• Java: $JAVA_BIN ($($JAVA_BIN -version 2>&1 | head -1))"

# Dependencias del viewer
echo "• Instalando dependencias del viewer (npm)…"
( cd cam/viewer && npm install --no-audit --no-fund )

# JAR de Paper via API v3 (la v2 ya está sunset)
if [ ! -s server116/paper-1.16.5.jar ]; then
  echo "• Descargando Paper 1.16.5 (API v3)…"
  mkdir -p server116
  URL=$(curl -fsSL "https://fill.papermc.io/v3/projects/paper/versions/1.16.5/builds" \
    | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const b=JSON.parse(d); const s=[...b].reverse().find(x=>x.channel==="STABLE")||b[b.length-1]; console.log(s.downloads["server:default"].url)})')
  [ -n "$URL" ] || fail "No pude resolver la URL de Paper 1.16.5"
  curl -fL -o server116/paper-1.16.5.jar "$URL"
fi
SIZE=$(stat -c%s server116/paper-1.16.5.jar 2>/dev/null || echo 0)
[ "$SIZE" -gt 1000000 ] || fail "El JAR de Paper parece inválido (${SIZE} bytes)"
echo "• Paper OK (${SIZE} bytes)"

# Config base del servidor (solo si no existe)
if [ ! -f server116/server.properties ]; then
  cp server116/server.properties.example server116/server.properties 2>/dev/null || true
fi
printf 'eula=true\n' > server116/eula.txt
mkdir -p server116

# Estado inicial vacío y seguro (sin planes viejos)
printf '{"planId":0,"t":0,"batches":[]}\n' > cam/plans.json
printf '{"t":0}\n' > cam/cron.lock
printf '' > cam/inbox.jsonl
printf '%s' "$(date +%s%3N)" > cam/inbox.cursor
printf '' > cam/history.jsonl

# Unidades systemd de usuario (con ruta real de esta PC)
if command -v systemctl >/dev/null 2>&1; then
  echo "• Instalando servicios systemd --user…"
  EXISTING_NAME="$(id -un)"
  NODE_BIN="$(command -v node)"
  for svc in embercam-viewer embercam-watchdog; do
    sed "s#__EMBERCRAFT_ROOT__#$ROOT#g; s#/usr/bin/node#$NODE_BIN#g" \
      "systemd/$svc.service.template" > "$HOME/.config/systemd/user/$svc.service" 2>/dev/null || mkdir -p "$HOME/.config/systemd/user"
  done
  mkdir -p "$HOME/.config/systemd/user"
  for svc in embercam-viewer embercam-watchdog; do
    sed "s#__EMBERCRAFT_ROOT__#$ROOT#g; s#/usr/bin/node#$NODE_BIN#g" \
      "systemd/$svc.service.template" > "$HOME/.config/systemd/user/$svc.service"
  done
  systemctl --user daemon-reload
  systemctl --user enable embercam-viewer embercam-watchdog >/dev/null 2>&1 || true
  loginctl enable-linger "$EXISTING_NAME" 2>/dev/null || true
  echo "  ✓ servicios instalados (arrancan con ./ember-start.sh)"
else
  echo "⚠ Sin systemd: arranca el viewer a mano con: cd cam/viewer && MC_VERSION=1.16.5 node viewer.js"
fi

echo ""
echo "== Listo. Sigue el README: =="
echo "  1) ./ember-start.sh"
echo "  2) ./ember-status.sh"
echo "  3) Abre http://127.0.0.1:3001 (panel) y http://127.0.0.1:3000 (camara 3D)"
echo "  4) Entra a Minecraft Java 1.16.5 -> Multijugador -> 127.0.0.1"
