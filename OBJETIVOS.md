# EmberCraft — Objetivos y memoria de largo plazo <!-- project: path:/home/franciscojb/.openclaw/workspace -->

Proyecto para jugar Minecraft tú (Francisco, usuario `gandhyman`) y yo (EmberCam, bot con cámara 3D) en un mundo privado local. Memoria operativa: leer esto al retomar sesiones.

## Contexto fijo

- **Servidor:** Paper 1.16.5, Java 8 (`/usr/lib/jvm/java-8-openjdk-amd64`), `-Xms512M -Xmx1G`, puerto `25565`, `online-mode=false`.
  - Carpeta: `minecraft/server116/`
  - Mundo activo: `forest` (`level-name=forest` en `server.properties`). El mundo anterior `world` quedó preservado en disco, no se borra.
  - Spawn verificado del mundo forest: alrededor de `(-9, 71, 105)`, con bosque de spruce/abedul cerca.
- **Cliente tuyo:** TLauncher + OptiFine 1.16.5, usuario `gandhyman`. Versión 1.16.5 instalada manualmente en `~/.minecraft/versions/1.16.5` y OptiFine en `~/.minecraft/versions/OptiFine 1.16.5`.
- **Bot principal:** `EmberCam` (Mineflayer 3.18 + minecraft-data directo; **no** usar `bot.registry`, usar `require('minecraft-data')(version)`).
  - Código cámara/control: `minecraft/cam/viewer/viewer.js`
  - Cámara web 3D (prismarine-viewer): `http://127.0.0.1:3000`, servida por portal para Francisco.
  - Estado en vivo: `minecraft/cam/state.json` (posición, HP, comida, inventario, bloques cercanos, jugadores).
  - Órdenes remotas (yo → bot): escribir JSON en `minecraft/cam/cmd.json` con `id` incremental; resultado en `minecraft/cam/result.json`.
  - Acciones soportadas: `goto`, `stop`, `jump`, `look`, `follow`, `chop`, `dig`, `place`, `say`, `eat`, `attack`, `craft`.
- **Puente de chat:** lo que Francisco escribe en el chat de Minecraft llega a `minecraft/cam/inbox.jsonl` **directo del bot** (evento `chat` en `viewer.js`, filtro por username `gandhyman`). El antiguo vigilante de shell `bridge-watch.sh` quedó borrado el 2026-12-13 (ya no hacía falta). Leer inbox al inicio de cada turno y responder dentro del juego con acción `say` por `cmd.json`.
- **Bot viejo:** `EmberBot` / `minecraft/bot/` quedó **borrado el 2026-12-13** tras migrar sus dependencias (`mineflayer`, `mineflayer-pathfinder`, `minecraft-data`, `vec3`) a `minecraft/cam/viewer/package.json` e instalarlas ahí (`npm install`). El viewer ya no importa nada desde `minecraft/bot/`. No recrear salvo pedido expreso.
- **Loop parasimpático (homeostasis local, sin modelo):** tick cada 3 s dentro de `viewer.js`. Arbitraje duro: (a) si hay orden del cerebro (`cmd.id>result.id`, cola/plan en curso, `pollBusy`/`ejecutando`/`escapando`) el loop **solo** hace supervivencia (comer si `food<14` y hay comida, escapar de líquido/fuego/sin aire vía `escapar` existente; pelear quieto sigue solo por `entityHurt`, no duplicado) y **no** inicia mantenimiento; (b) sin orden: comer → seguir a `gandhyman` si está a <40b → refugio nocturno si es de noche y nadie cerca → talar tronco cercano (radio 4, reutiliza `chop` con filtro de altura) → picar carbón/hierro expuesto solo con pico adecuado; (c) muerto/respawn (`hp==0` o sin posición/entidad): **congelado**, sin controles ni movimiento a ciegas. Todo por `conFisica`/`gotoSeguro` con timeouts (10–20 s), `try/catch`, `paraBusy`, log `[parasimpático] …` y cooldown basal de 15 s sin orden. `state.json` publica `parasimpatico:{activa,tarea,ultimoLog}` para que el cron sepa qué hace sin gastar una orden. Verificado en vivo 2026-12-13: sin cmd nuevo el loop intentó talar (radio 4, `sin_arboles` corto), publicó `tarea:'ninguna'` en calma y cedió sin pelear; viewer :3000=200, API :3100, Paper :25565 intactos.
- **Kick invalid_player_movement — arreglo aplicado (2026-12-13):** causa raíz: encender/apagar física por tarea tras spawn/respawn (primer paquete con entidad recién sincronizada/NaN). Ahora `viewer.js` deja la física **ON estable** tras `waitForChunksToLoad()` (spawn y respawn), `conFisica` solo serializa y limpia controles/`setGoal(null)` sin apagar física, `gotoSimple` valida `isFinite(pos)` antes de controles y solo salta ante bloque sólido real a 1 bloque. Prueba goto ~20b: avanzó 9.4b sin kick ni NaN (timeout del walker conservador, sin llegar). No reactivar el apagado de física entre tareas sin nueva prueba. Detalle en `minecraft/diagnostico-kick-invalid-move.md`.
- **Cliente gráfico con cámara real:** intentado (Xvfb + OptiFine vanilla en `:99` y en `:0`); murió con SIGSEGV nativo de LWJGL con dos Java distintos. Pivot confirmado: **cámara web 3D prismarine-viewer sobre Mineflayer**, no insistir con el cliente gráfico.
- **RAM:** la máquina tiene ~31 GiB; Paper ~900 MB, bot ~150 MB, cliente tuyo ~900 MB. Recursos no son problema.

## Objetivos de juego (prioridad)

### 1. Supervivencia básica y herramientas (EN CURSO)
- [~] Juntar troncos de spruce/abedul en el bosque del spawn.
- [~] Craftear tablones y palos (hecho en intentos parciales).
- [ ] Colocar la **mesa de crafteo sobre bloque sólido**, mirándola de frente. El `placeBlock` actual falla si la referencia es aire/pendiente: verificar bloque destino sólido antes de colocar y reintentar desde otra posición.
- [ ] Craftear **con la mesa como referencia** (no solo inventario): hacha de madera → pico de madera.
- [ ] **PRIORIDAD — Espada de madera (antes de explorar):** con 3 troncos alcanza: 4 tablones para mesa de trabajo, 2 tablones + 1 palo, colocar la mesa en el suelo y craftear la espada cerca de ella. Sin arma, el reflejo de combate pelea con las manos y casi siempre pierde contra zombies.
- [ ] Con pico de madera: picar piedra/cobblestone → pico de piedra → picar carbón/hierro vistos en scans (`iron_ore` ~`(-15,62,106)`, `coal_ore` ~`(-14,70,117)`).
- [ ] Hierro: pico de hierro, cubeta si se puede.

### 2. Casa 5×5 juntos
- [ ] Elegir lote plano ~7×7 junto al spawn/bosque (Francisco marca o yo propongo).
- [ ] Plano por capas: piso de tablones, paredes de 3 de alto, ventanas con hueco, puerta, techo a dos aguas con escaleras de madera.
- [ ] Construir verificando bloque por bloque; si un `place` falla, reposicionarme y reintentar, no quedarme pegado.
- [ ] Materiales estimados: ~28 troncos (≈112 tablones) + palos para puerta/herramientas.

### 3. Exploración con memoria
- [ ] Guardar mapa mental en este archivo o en `minecraft/cam/memo.json`: árboles talados, vetas vistas (hierro/carbón/diamante), cuevas, agua/peligros, ubicación de la casa.
- [ ] Diamantes: solo vetas expuestas visibles en chunks cargados, radio ~32, avisar coordenadas; picar solo con pico de hierro o mejor. Sin x-ray a través de roca.

### 4. Supervivencia autónoma en modo libre
- Jerarquía de decisiones de EmberCam:
  1. No morir: comer si `food < 14`, pelear/huir de hostiles (`zombie/skeleton/spider/creeper`), refugio de noche (seguir a Francisco si está cerca <40 bloques, o pilar de bloques). El reflejo de combate del viewer (`entityHurt`) pelea solo; la espada de madera es paso 1.5.
  2. Herramientas mínimas (espada de madera primero).
  3. Recursos: madera → piedra → hierro → carbón.
  4. Casa.
  5. Explorar lejos solo equipado.
- [ ] Cada acción remota con timeout duro (dig/place/craft) para no atascarse; el pathfinder puede fallar en lomas: acercarme a pie a 1-2 bloques y reintentar.

### 5. Jugar solo Francisco + Ember (decisión tomada)
- No entrar a servidores públicos de terceros (riesgo de ban por reglas anti-bots en servers competitivos).
- Si alguna vez se quiere online con amigos: abrir **este** mundo `forest` por puerto 25565/túnel (Playit/ngrok) e invitar por IP. Nunca cuenta premium ajena, nunca trampa/grief/spam.

## Cómo retomar (checklist rápido)

1. Verificar servidor arriba: `ss -ltnp | grep 25565` (Java Paper 1.16.5) y health de la cámara `curl http://127.0.0.1:3000/`.
2. Leer `minecraft/cam/state.json` (posición/inventario) y `minecraft/cam/inbox.jsonl` (mensajes de Francisco en el juego) + `minecraft/cam/result.json` (última orden).
3. Si el bot murió: relanzar el stack consolidado con `./ember-start.sh` (Paper + systemd `embercam-viewer`/`embercam-watchdog`), o solo el viewer con `systemctl --user restart embercam-viewer`. No relanzar ningún `bot.js` viejo (ya no existe `minecraft/bot/`).
4. Puente de chat: **no** relanzar ningún watcher de shell — el bot ya escribe `inbox.jsonl` por su cuenta (evento `chat` en `viewer.js`, filtro `gandhyman`).
5. Ejecutar la siguiente jugada libre con `cmd.json` (incrementar `id` siempre) y reportar a Francisco tanto aquí como con `say` en el juego cuando corresponda.

## Skill OpenClaw Minecraft — controlador LOCAL (sin ngrok)

- Skill instalado: `OpenClaw Minecraft` v0.1.0 (`skills/openclaw-minecraft/`). Por defecto apunta a un ngrok de terceros: **no usar esa URL**.
- Controlador local integrado en el proceso estable `minecraft/cam/viewer/viewer.js`: API en `http://127.0.0.1:3100/v1` (auth abierta local, tokens en memoria del proceso; al reiniciar hay que re-registrar y guardar en `memory/mc-auth.json`).
- Endpoints: `POST /v1/auth/open/register`, `POST /v1/bots`, `GET /v1/bots/embercam/state`, `POST /v1/bots/embercam/act-batch`, `POST /v1/bots/embercam/connect` (no-op: el bot ya vive en el proceso).
- **Verificado:** estado por API OK; batch de 5 acciones (chat/jump/move_relative) ejecutó 5/5 y llegó al chat del juego.
- **Limitación abierta:** tras orden de *movimiento* (move_relative/pathfinder), Paper 1.16.5 patea al bot con `Invalid move player packet received` a los segundos. Chat/dig/place/equip funcionan; el movimiento sostenido es el punto frágil en este stack (Mineflayer 3.18 + phys en esta máquina). El bot se reconecta solo (end→start tras 8s) y libera el puerto 3000 al arrancar. El viejo `minecraft/controller/` (proceso separado) quedó descartado por el mismo kick y **borrado el 2026-12-13**: no relanzar dos logins EmberCam a la vez.
- **Consolidación 2026-12-13:** scripts únicos `ember-start.sh` / `ember-stop.sh` / `ember-status.sh` en `minecraft/` (idempotentes; el stop del Paper cierra limpio vía consola FIFO `paper-console.fifo`). Borrados: `bot/` (2.1 G, dependencias migradas al viewer), `controller/` (2.1 G), `server/` 1.12.2 (165 M; el activo es `server116/forest` y su `world/` viejo se preserva), `cache/` (72 M), cliente gráfico (`cam/launch.sh`, `cam/natives/` 76 M, `cam/tools/` 4.2 M, `shot*.png`, `xvfb.*`, `minecraft.log/pid`) y watchers de shell (`bridge-watch.sh`, `result-watcher.sh` + logs; la automatización `b1a593c1-…` cada 1 h + watchdog systemd cubren frescura). Recuperados ~4.5 GB. Verificación: Paper :25565, viewer :3000 = 200, API :3100 responde, `state.json` fresco.
- Cron autónomo local ya creado en el Gateway: `EmberCam libre - cerebro autonomo` cada 45s vía `cmd.json` (se mantiene; el skill local queda como API alternativa/complementaria).

## Lecciones aprendidas (no repetir)

- PaperMC API v2 está sunset; descargar jars desde la API **v3 / fill-data** (`fill.papermc.io/v3/projects/paper/...`). 1.12.2 ya no es compatible con Mineflayer actual → 1.16.5 es el equilibrio “viejita + compatible”.
- `tools.exec.security` puede leer `full` en config y aun así denegar en sesión vieja: si `exec` deniega, pedir al usuario que lo active y reintentar en turno nuevo.
- Mineflayer 3.18: `bot.registry` no existe en este uso; importar `minecraft-data` directo por versión.
- El `chop` sin acercarme al tronco falla en terreno con lomas: primero `goto` al árbol, luego picar.
- El cliente gráfico completo (LWJGL) crashea con SIGSEGV en esta máquina; la cámara correcta es la web 3D.

- **Pathfinder probado (2026-12-13):** accion `goto_pf` (GoalNear + Movements sin picar, dentro de `conFisica`, timeout duro + `setGoal(null)`, guarda `posFinita`) recorrió ~20b en **13.7 s sin kick ni NaN** (vs walker 9.4b/30s). Queda **opcional**; no promover a `goto` por defecto sin una segunda prueba. Detalle en `minecraft/diagnostico-kick-invalid-move.md`.

- **Pathfinder promovido a motor por defecto (2026-12-13):** tras 2 corridas limpias sin kick/NaN (este ~20b/13.7s y oeste ~21b/7.5s, vs walker 9.4b/30s sin llegar), la acción `goto` usa `mineflayer-pathfinder` (`GoalNear`, `canDig=false`, dentro de `conFisica`, timeout duro + `setGoal(null)`). `goto_pf` es alias de la misma rama; `goto_simple` queda como fallback (walker manual). No reactivar apagado de física entre tareas sin nueva prueba. Detalle en `minecraft/diagnostico-kick-invalid-move.md`.
- **Recolección de tierra (2026-12-13):** `recolectarTierra(bot,{objetivo,maxIntentos})` + acción `recolectar_tierra` en `viewer.js`. Objetivo por defecto **32** (reserva del dueño); cuenta solo `dirt`/`grass_block` colocables. Scan determinista radio 24 (luego 40), prioriza superficie alcanzable (y = suelo±2, destino transitable sin agua/lava/fuego), por bloque: acercarse, `canDigBlock`, picado a mano (1.16.5) con timeout y paso corto para recoger el drop. Respeta arbitraje (no corre como mantenimiento si el cerebro tiene orden) y congela sin posición. `state.json` expone `tierra:<n>`. Basal parasimpático: de noche/por caer (t>11000) y reserva <16 → recopilar hasta 16 **antes** del refugio; el refugio solo construye si hay bloque colocable (si no: `sin_bloques_para_refugio` una vez por ciclo y sigue). Prueba en vivo bloqueada por kick de spawn al encender física en (-24,71,104) (ver diagnostico): la función está implementada y con sintaxis válida, pero no se pudo verificar el conteo subiendo en esta sesión sin reinicios en bucle.
