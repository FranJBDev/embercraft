# EmberCraft

Minecraft Java **1.16.5** (Paper) + bot autónomo **EmberCam** (Mineflayer) con cámara 3D web, panel de supervisión, cola de planes, reflejos locales y cerebro OpenClaw programado.

Este repo deja todo funcionando en otra PC con Linux clonando el proyecto e instalando lo que falta. No necesitas copiar `node_modules`, JARs del servidor, mundos ni archivos de estado: el instalador los crea/descarga.

---

## 1. Qué incluye

| Pieza                                         | Puerto / acceso                         | Qué hace                                                                 |
| --------------------------------------------- | --------------------------------------- | ------------------------------------------------------------------------ |
| Paper 1.16.5 (`server116/`)                   | `25565` (TCP, todas las interfaces)     | Servidor Minecraft del mundo `forest`.                                   |
| EmberCam viewer (`cam/viewer/viewer.js`)      | cámara `3000`, API skill `3100`         | Bot Mineflayer: juega, ejecuta planes, reflejos (comer, escapar, pelear quieto), reporta estado. |
| Panel (`cam/dashboard/server.js`)             | `http://127.0.0.1:3001`                 | Solo lectura: cron, viewer/systemd, vigilante, bot, comandos, timeline, mapa, chat, sesiones, binds. |
| Vigilante (`cam/watchdog.sh`)                 | systemd `embercam-watchdog`             | Si `state.json` tiene >90 s y el viewer sigue activo, lo reinicia.       |
| Cola de planes (`cam/plans.json` + `cmd.json`) | archivos locales                        | El cerebro escribe 3-5 batches; el bot los drena sin esperar al modelo.  |
| Cerebro OpenClaw (cron)                       | Gateway `automations` cada 3600 s       | Respaldo horario. El trabajo real va por cola de planes + disparos guardados. |

Puertos de gestión (`3000`, `3001`, `3100`) escuchan solo en `127.0.0.1`. El `25565` del juego escucha en todas las interfaces para que puedas entrar desde tu PC.

---

## 2. Requisitos

- **SO:** Linux con systemd de usuario (probado en Ubuntu). PowerShell/Windows no está soportado por los scripts `*.sh`.
- **Java:** OpenJDK **8** para Paper 1.16.5 (el script prefiere `/usr/lib/jvm/java-8-openjdk-amd64/...` si existe; si no, usa el `java` del PATH y Paper funciona en 8+).
  - Ubuntu/Debian: `sudo apt install openjdk-8-jre-headless openjdk-17-jre-headless` (el 17 sirve si tu launcher/cliente lo requiere).
- **Node:** `>= 18` y `npm`. En esta instalación se usó Node v26; cualquier 18+ debería bastar para Mineflayer 3.18 + prismarine-viewer 1.28.
- **Git** y **curl**.
- **OpenClaw Gateway** corriendo en la PC destino si quieres el cerebro autónomo (cron). Sin Gateway, el bot igual juega con planes manuales en `cmd.json`/`plans.json`.
- **Cliente Minecraft Java 1.16.5** para entrar tú (TLauncher, Prism Launcher, launcher oficial con versión 1.16.5, etc.). No viene en el repo: se instala aparte en `~/.minecraft`.

RAM orientativa: servidor ~1 GB, bot ~150-250 MB, panel despreciable. Con 4 GB libres va sobrado; con 32 GB actuales ni se nota.

---

## 3. Clonar e instalar (PC nueva)

```bash
git clone <URL_DE_TU_REPO> embercraft
cd embercraft
./install.sh
```

`install.sh` es idempotente y hace, en orden:

1. Verifica Node/npm/curl/Java y falla con mensaje claro si falta algo.
2. `npm install` en `cam/viewer/` (`mineflayer@3.18.0`, `mineflayer-pathfinder`, `minecraft-data`, `prismarine-viewer`, `three`, `vec3`).
3. Descarga **Paper 1.16.5** desde la API v3 de PaperMC si no existe el JAR (verifica tamaño > 1 MB).
4. Copia `server116/server.properties.example` → `server116/server.properties` (solo si no existe) y deja `eula=true`.
5. Deja el estado inicial seguro: `plans.json` vacío, `cron.lock` en `{"t":0}`, `inbox.jsonl`/historial vacíos.
6. Instala las unidades systemd de usuario (`embercam-viewer`, `embercam-watchdog`) con la ruta real de esta clonación y el binario de Node detectado, hace `daemon-reload`, `enable` y `loginctl enable-linger` (para que sigan tras cerrar sesión).

> **Rutas:** todo el código runtime usa rutas relativas a su carpeta (sin rutas absolutas del autor). Las únicas rutas absolutas generadas son las de las unidades systemd, que `install.sh` rellena con `__EMBERCRAFT_ROOT__` → la ruta de tu clon.

### Qué NO viene en el repo (a propósito)

- `node_modules/` — se instala con `install.sh`.
- El JAR de Paper — se descarga en el paso 3.
- Los mundos `forest/` y `world/` — son tu partida; respáldalos aparte si quieres conservarlos (ver §8).
- Estado vivo (`state.json`, `cmd.json`, `result.json`, `history.jsonl`, `inbox.jsonl`, logs) — se recrea al arrancar.
- Secretos (`memory/mc-auth.json`, `.env`): nunca se commitean. Ver `.gitignore`.

---

## 4. Arrancar, parar y diagnosticar

```bash
./ember-start.sh          # Paper + viewer + watchdog (idempotente, no duplica)
./ember-start.sh paper    # solo el servidor
./ember-start.sh viewer   # solo viewer + watchdog (systemd)
./ember-status.sh         # puertos, systemd, procesos, edad de state.json, salud :3000/:3001
./ember-stop.sh           # parada limpia de todo (Paper por consola FIFO)
./ember-stop.sh viewer    # solo bot + vigilante
./ember-stop.sh paper     # solo el servidor
```

Salud rápida:

```bash
curl -s -o /dev/null -w "camara %{http_code}\n" http://127.0.0.1:3000/
curl -s -o /dev/null -w "panel  %{http_code}\n" http://127.0.0.1:3001/
curl -s http://127.0.0.1:3001/api/status | head -c 400
ss -ltnp | grep -E ':(25565|3000|3100|3001)\b'
```

### Servicios systemd (los crea install.sh)

```ini
# embercam-viewer.service  → node viewer.js, Restart=always, RestartSec=45
# embercam-watchdog.service → cam/watchdog.sh, Restart=always
```

Útiles:

```bash
systemctl --user status embercam-viewer embercam-watchdog
systemctl --user restart embercam-viewer
journalctl --user -u embercam-viewer -n 50 --no-pager
```

### Panel y cámara

- Panel de supervisión: `http://127.0.0.1:3001` (solo lectura: cron, viewer, vigilante, bot, comandos, timeline con pausas, mapa de rastro, chat por mensaje, sesiones, binds).
- Cámara 3D: `http://127.0.0.1:3000` (prismarine-viewer, tercera persona siguiendo a EmberCam). Solo loopback: no es accesible desde otros equipos de tu red.

---

## 5. Entrar a jugar (tu cliente)

1. Instala un launcher de Minecraft Java y la versión **1.16.5** exacta (el servidor es Paper 1.16.5; otras versiones no entran).
2. En el juego: **Multijugador → Agregar servidor → `127.0.0.1`** (puerto 25565 por defecto).
3. El servidor está en `online-mode=false` (offline/LAN): entras con el nombre/usuario que ponga tu launcher, sin cuenta premium.

> Si juegas desde otra PC de tu red, usa la IP local de la PC del servidor (`192.168.x.x`) en vez de `127.0.0.1`.

---

## 6. Cómo operarlo

### Estado en vivo

Todo el estado pasa por archivos en `cam/`:

| Archivo              | Qué es                                                                 |
| -------------------- | ---------------------------------------------------------------------- |
| `cam/state.json`     | Posición (exacta, desde aquí sale toda coordenada), HP, comida, inventario, bloques cercanos, jugadores, rastro, `physOn`, `escapando`. Se escribe cada 2 s. |
| `cam/cmd.json`       | Una orden (o un batch). Forma: `{"id":N,"t":<ms>,"batch":[{"action":"...","args":{...}}]}` |
| `cam/plans.json`     | Cola de planes del cerebro: `{"planId":N,"t":<ms>,"batches":[[...],[...]]}` (3-5 batches). |
| `cam/result.json`    | Resultado del último batch ejecutado, con `pendientes` y `error`.     |
| `cam/history.jsonl`  | Timeline: un paso por línea `{t,tipo,id,action,dur,result,pos}` + eventos `muerte`/`spawn`/`peligro`/`error`. |
| `cam/inbox.jsonl`    | Chat filtrado: solo líneas JSON `{t,from,text}` de `gandhyman`.        |
| `cam/cron.lock`      | JSON `{"t":ms}`; libre si `t=0`, no existe, o tiene ≥300 s.           |
| `cam/cron_last.json` | Última corrida del cerebro (lo escribe el cron en cada turno).         |

**IDs:** el id nuevo siempre es `max(cmd.id, result.id) + 1`, releído **justo antes** de escribir. El viewer compara con `<=` (los ids viejos/detrás nunca se re-ejecutan) y marca como *interrumpido* cualquier comando pendiente tras un reinicio.

### Acciones permitidas (lista blanca)

`goto`, `goto_simple`, `chop`, `dig`, `place`, `craft`, `follow`, `attack` (solo mobs hostiles, nunca jugadores), `eat`, `say`, `jump`, `look`, `stop`.

- `say` acepta `args.text` **o** `args.message`.
- `chop` busca troncos a la altura del bot, camina solo si no hay, reintenta 3 veces y devuelve `error: sin_arboles` solo si se rinde — el cerebro no microdirige cada árbol.
- Movimiento: todo va **a pie** (`gotoSimple`) con la física encendida solo durante el trayecto (`conFisica`). El pathfinder quedó desactivado por diseño (disparaba `invalid_player_movement`); `goto` está reimplementado sobre el walker.

### Cerebro autónomo (OpenClaw cron)

- Job `EmberCam libre - cerebro autonomo`, cada **3600 s** como respaldo, sesión aislada, modelo `openrouter/meta/muse-ember-1.1:free` fijado en el payload (sin esto el cron caía al modelo gratuito limitado y moría en 429).
- El trabajo real no espera al tick horario: el viewer drena la cola de planes y **dispara al cerebro** (`openclaw cron run <jobId>`, sin `--force`) solo cuando la cola se vacía, hay error, o llega un mensaje tuyo — con guardas: lock ocupado, cooldown 30 s, tope diario, y debounce suave de 60 s para ráfagas de chat (sin reiniciar la cuenta).
- El prompt completo del cron está en `OBJETIVOS.md` (§ cómo retomar) y debe exigir: leer `result.json` justo antes de escribir ids, posición solo desde `state.json`, un solo `say` por batch, y batches de 5-10 acciones.
- Sin Gateway en la PC destino, opera el bot a mano con `cmd.json`/`plans.json` (mismo formato): funciona igual, solo que tú eres el cerebro.

### Reflejos locales (sin modelo, dentro del viewer)

- **Comer** con HP < 8 si hay comida (nunca bloqueado por estar quieto).
- **Escapar** de agua/lava/fuego/sin aire al instante (`breath`/`health`), con prioridad sobre cualquier batch.
- **Pelear quieto**: si un hostil lo golpea cerca, rota y ataca **sin caminar** (los zombies se acercan solos). Sin espada pelea a mano — por eso la espada de madera es prioridad de juego (ver `OBJETIVOS.md`).
- Al spawnear: física apagada, 2 s de estabilización, chunks con timeout, y quieto hasta nueva orden.

---

## 7. Seguridad

- Cámara (`:3000`), API (`:3100`) y panel (`:3001`) escuchan **solo en `127.0.0.1`**. En el panel, tarjeta **SEGURIDAD (binds)** lo audita en vivo.
- El servidor de juego (`:25565`) sí escucha en todas las interfaces: cualquiera en tu LAN con cliente 1.16.5 puede entrar (es `online-mode=false`). Si lo expones a internet, hazlo con túnel y contraseña de whitelist — no abras el 25565 al aire.
- **Nunca subas:** `.env`, `memory/mc-auth.json`, tokens, ni el JAR/mundos si no quieres. Todo eso está en `.gitignore`.
- El chat del juego es entrada no confiable: el viewer filtra por username del *evento* (solo `gandhyman`) y el cron solo ejecuta acciones de la lista blanca.

---

## 8. Respaldar tu partida (opcional, fuera de git)

Los mundos pesan y cambian a cada segundo; no van en el repo. Para conservar tu progreso, copia aparte (con el servidor parado):

```bash
./ember-stop.sh paper
tar czf ~/embercraft-mundo-backup.tar.gz -C server116 forest forest_nether forest_the_end
./ember-start.sh paper
```

Para restaurar en otra PC: clona, corre `./install.sh`, descomprime el tar en `server116/` y arranca. El mundo activo es `forest` (`level-name=forest` en `server.properties`); el `world/` anterior quedó preservado en disco.

---

## 9. Solución de fallos

| Síntoma | Qué revisar |
| --- | --- |
| `install.sh` falla por Java | Instala OpenJDK 8 (Paper 1.16.5). `java -version` debe responder. |
| `install.sh` falla por Node | Node ≥ 18 + npm en PATH. |
| El bot entra y sale solo | Kick histórico `invalid_player_movement`: el bot debe quedar quieto tras spawn (física off) y solo moverse por `goto_simple`/`conFisica`. Revisa que no haya un segundo login con el mismo nombre y que `viewer.log` tenga `login OK` sin `kicked:` repetidos. |
| `state.json` viejo (>15 s) | El vigilante lo reinicia a los 90 s si el servicio sigue activo. Mira `systemctl --user status embercam-viewer` y `journalctl --user -u embercam-viewer`. |
| El cron da 429 | El job debe tener `model: openrouter/meta/muse-ember-1.1:free` fijado. Sin fijar, cae al gratuito limitado. |
| Disparos al cerebro fallan (`code: 1`, stderr vacío) | El detalle va en **stdout**: el log ahora guarda `stdout` recortado (300). Revisa `viewer.log` línea `[cam] disparo fallo ...`. |
| No entra tu cliente | Versión exacta **1.16.5** en ambos lados y `online-mode=false`. Prueba `127.0.0.1` en la misma PC primero. |
| Panel en blanco | `curl http://127.0.0.1:3001/api/status`. Si responde, el panel está vivo; es solo lectura. |

Diagnóstico rápido completo: `./ember-status.sh` + tarjeta **SEGURIDAD** del panel.

---

## 10. Estructura del repo

```text
.
├── README.md                  ← este archivo
├── install.sh                 ← instalador (deps + Paper + systemd)
├── ember-start.sh             ← arranca Paper + viewer + watchdog
├── ember-stop.sh              ← parada limpia
├── ember-status.sh            ← diagnóstico
├── run-server.sh              ← lanza Paper (con consola FIFO)
├── setup.sh                   ← (histórico) descarga vieja; install.sh lo reemplaza
├── OBJETIVOS.md               ← memoria operativa y objetivos de juego
├── diagnostico-kick-invalid-move.md
├── systemd/                   ← plantillas de unidades (rutas vía install.sh)
├── server116/                 ← Paper (JAR/mundo NO van en git; ver .gitignore)
│   ├── server.properties.example
│   └── eula.txt
└── cam/
    ├── viewer/viewer.js       ← bot EmberCam (cámara + API :3100 + cola + reflejos)
    ├── viewer/package.json    ← dependencias del bot
    ├── dashboard/server.js    ← panel web :3001 (sin dependencias)
    ├── watchdog.sh            ← vigilante de frescura (>90 s)
    ├── chat/state/cmd/result/plans/history/inbox…  ← estado vivo (no commitear)
    └── tools/, natives/       ← artefactos locales del cliente gráfico (no commitear)
```

> Nota de diseño: el cliente gráfico completo de Minecraft (LWJGL) crasheaba en la PC original; la cámara correcta es la web 3D de prismarine-viewer sobre Mineflayer. No intentes revivir el cliente gráfico sin prueba nueva.

---

## 11. Licencia / uso

Proyecto personal para jugar en LAN con un bot propio. Minecraft y Paper son marcas de sus respectivos proyectos; este repo no incluye sus JARs ni assets. Úsalo en tu servidor o con permiso explícito del dueño del servidor en el que entre el bot.
# embercraft
