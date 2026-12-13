#!/bin/sh
# EmberCraft — diagnóstico rápido: puertos, systemd, procesos y tamaño.
ROOT="$(cd "$(dirname "$0")" && pwd)"
cd "$ROOT"

echo "== Puertos =="
ss -ltnp 2>/dev/null | grep -E ':(25565|3000|3100|3001)\b' || echo "(ninguno escuchando)"

echo
echo "== systemd (usuario) =="
systemctl --user list-units --type=service --no-legend 2>/dev/null | grep -i ember || echo "(sin unidades ember*)"

echo
echo "== Procesos =="
ps aux | grep -Ei 'paper-1\.16\.5|node viewer\.js'  | grep -v grep || echo "(sin procesos)"

echo
echo "== Estado del bot (edad de state.json) =="
node -e 'try{const s=require("./cam/state.json");const age=Date.now()-s.t;console.log("pos",s.pos,"hp",s.hp,"food",s.food,"edad_ms",age, age<15000?"✓ fresco":"⚠ viejo")}catch(e){console.log("sin state.json legible:",e.message)}' 2>/dev/null || echo "(sin node o sin state)"

echo
echo "== Tamaño por carpeta =="
du -sh ./* 2>/dev/null | sort -h

echo
echo "== Viewers =="
curl -s -o /dev/null -w "viewer :3000 -> %{http_code}\n" http://127.0.0.1:3000/ 2>/dev/null || echo "viewer :3000 -> sin respuesta"
curl -s -o /dev/null -w "panel  :3001 -> %{http_code}\n" http://127.0.0.1:3001/ 2>/dev/null || echo "panel  :3001 -> sin respuesta (opcional)"
