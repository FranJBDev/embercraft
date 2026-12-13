#!/bin/sh
# EmberCraft — parada consolidada. Detiene viewer/watchdog (systemd) y el Paper (cierre limpio).
# Uso: ./ember-stop.sh           -> detiene todo
#      ./ember-stop.sh paper     -> solo el servidor Paper (forest)
#      ./ember-stop.sh viewer    -> solo viewer + watchdog
set -eu
ROOT="$(cd "$(dirname "$0")" && pwd)"
cd "$ROOT"
WHAT="${1:-all}"

stop_viewer() {
  echo "• Deteniendo embercam-watchdog…"
  systemctl --user stop embercam-watchdog 2>/dev/null || true
  echo "• Deteniendo embercam-viewer…"
  systemctl --user stop embercam-viewer 2>/dev/null || true
  pkill -f "node viewer.js" 2>/dev/null || true
}

stop_paper() {
  PID="$(ss -ltnp 2>/dev/null | grep ':25565 ' | sed -n 's/.*pid=\([0-9]*\).*/\1/p' | head -1 || true)"
  if [ -z "${PID:-}" ]; then
    echo "• Paper no estaba corriendo"
    return
  fi
  echo "• Deteniendo Paper (pid $PID) con cierre limpio…"
  if [ -p paper-console.fifo ]; then
    echo "stop" > paper-console.fifo 2>/dev/null || true
    for i in $(seq 1 30); do
      kill -0 "$PID" 2>/dev/null || break
      sleep 1
    done
  fi
  if kill -0 "$PID" 2>/dev/null; then
    echo "  (sin consola/FIFO o sin respuesta: SIGTERM)"
    kill -TERM "$PID" 2>/dev/null || true
    for i in $(seq 1 15); do kill -0 "$PID" 2>/dev/null || break; sleep 1; done
  fi
  if kill -0 "$PID" 2>/dev/null; then
    echo "  ⚠ no salio limpio; SIGKILL como ultimo recurso"
    kill -KILL "$PID" 2>/dev/null || true
  else
    echo "  ✓ Paper detenido limpio"
  fi
}

case "$WHAT" in
  viewer) stop_viewer ;;
  papel|paper|server) stop_paper ;;
  all|todo|"") stop_viewer; stop_paper ;;
  *) echo "Uso: $0 [all|viewer|paper]"; exit 1 ;;
esac

echo "== Detenido. Estado: ./ember-status.sh =="
