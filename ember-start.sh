#!/bin/sh
# EmberCraft — arranque consolidado (Paper 1.16.5 + EmberCam viewer + watchdog)
# Idempotente: no duplica procesos. Uso: ./ember-start.sh [paper|viewer|all]
# Ver ember-status.sh para diagnostico. Mundo activo: forest (server116/server.properties).
set -eu
ROOT="$(cd "$(dirname "$0")" && pwd)"
cd "$ROOT"
WHAT="${1:-all}"

echo "== EmberCraft: arranque ($WHAT) =="

start_paper() {
  if ss -ltn 2>/dev/null | grep -q ':25565 '; then
    echo "• Paper ya escucha en :25565 (no se duplica)"
  else
    echo "• Levantando Paper 1.16.5 (mundo forest)…"
    nohup ./run-server.sh >> server116.log 2>&1 &
    echo "  pid $! — log: minecraft/server116.log"
    for i in $(seq 1 45); do
      sleep 2
      if ss -ltn 2>/dev/null | grep -q ':25565 '; then echo "  ✓ Paper escuchando en :25565"; break; fi
    done
  fi
}

start_viewer() {
  if systemctl --user is-active --quiet embercam-viewer 2>/dev/null; then
    echo "• embercam-viewer ya activo (systemd)"
  else
    echo "• Levantando embercam-viewer (systemd)…"
    systemctl --user start embercam-viewer
  fi
  if systemctl --user is-active --quiet embercam-watchdog 2>/dev/null; then
    echo "• embercam-watchdog ya activo"
  else
    echo "• Levantando embercam-watchdog (systemd)…"
    systemctl --user start embercam-watchdog || echo "  (sin unidad watchdog; no es critico)"
  fi
}

case "$WHAT" in
  paper|server) start_paper ;;
  viewer) start_viewer ;;
  all|todo|"") start_paper; start_viewer ;;
  *) echo "Uso: $0 [all|paper|viewer]"; exit 1 ;;
esac

echo "== Listo. Verifica con: ./ember-status.sh =="
