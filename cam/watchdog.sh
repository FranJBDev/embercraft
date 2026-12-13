#!/bin/sh
# Vigilante de frescura FUERA del modelo. Solo reinicia si el servicio esta ACTIVO
# (colgado vivo) y el estado tiene mas de 90s. Si esta en backoff (inactivo),
# NO interfiere: deja que systemd lo relance a su ritmo (RestartSec=45).
# Si el bot murio (hp==0) el estado sigue fresco y no toca nada.
CAM_DIR="$(cd "$(dirname "$0")" && pwd)"
STATE="$CAM_DIR/state.json"
LOG="$CAM_DIR/watchdog.log"
while true; do
  sleep 10
  T=$(node -e 'try{console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).t)}catch{console.log(0)}' "$STATE")
  AGE=$(( $(date +%s%3N) - T ))
  if systemctl --user is-active --quiet embercam-viewer && [ "$AGE" -gt 90000 ]; then
    echo "[watchdog] servicio activo pero state viejo ${AGE}ms (>90s), reiniciando $(date -Is)" >> "$LOG"
    systemctl --user restart embercam-viewer
    sleep 60
  fi
done
