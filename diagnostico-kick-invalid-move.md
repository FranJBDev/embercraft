# Diagnóstico kick invalid_player_movement — EmberCam (Paper 1.16.5 + Mineflayer 3.18)

> Resumen corto (actualizado 2026-12-14): la causa raíz es una incompatibilidad de dependencias. `minecraft-protocol` 1.68.0 instala `minecraft-data` 3.120.0, que define `entity_velocity` sin `velocityX`. Mineflayer 3.18 lee esos campos como `undefined`, la velocidad propia del bot se vuelve `NaN` y, al encender la física, la posición queda `NaN` y el servidor expulsa con `invalid_player_movement`. El fix es fijar `minecraft-data` 3.78.0 (PR #1, ya fusionado).

## Causa raíz (2026-12-14)

El `NaN` no viene de la física ni de encenderla en frío. Viene de la incompatibilidad de dependencias:

- `minecraft-protocol` 1.68.0 instala `minecraft-data` 3.120.0 anidado. Ese paquete define `entity_velocity` con un solo campo `velocity` ({x,y,z}).
- Mineflayer 3.18 lee `packet.velocityX`, `velocityY` y `velocityZ`. Esos campos quedan `undefined`.
- Cuando llega un `entity_velocity` con el `entityId` del bot, su velocidad se vuelve `NaN`. Eso pasa aunque la física esté apagada.
- Al encender la física, el primer tick calcula la posición con esa velocidad y la posición queda `NaN`. El servidor la rechaza con `invalid_player_movement`.

Evidencia:

- **Antes del fix** (`kick-log-verificado-1797194333526.jsonl`): los `entity_velocity` propios traen `vx`, `vy`, `vz` en `null`. `vel` pasa a `NaN` en `suelo_ok` con `fisica:false`. El primer tick deja `pos` en `NaN` en x y z, y `kicked` llega 15 ms después.
- **Con el override** `minecraft-data` 3.78.0 (`kick-log-verificado-1797227849526.jsonl`): `entity_velocity` llega con números y no hay `NaN`. La física se enciende, el bot se mantiene 3 s con posición finita y `onGround=true`, sin `kicked`, y el cierre es `observacion_completa`.

Fix: `cam/viewer/package.json` con `overrides.minecraft-protocol.minecraft-data = 3.78.0`, en PR #1 (`fix-entity-velocity`), fusionado en `main` (`ee12364`).

> Nota: las hipótesis 1 y 2 y el arreglo conservador de abajo se conservan como historial. Quedan superados por esta causa raíz.

## Hipótesis ordenadas (continuación)

1. **(Superada 2026-12-14) Encendido de física en frío tras spawn/respawn:** con física OFF el servidor mantiene al jugador en una posición autoritativa; al encenderla, Mineflayer calcula el primer movimiento desde una entidad recién creada/re-sincronizada (a veces NaN o teletransportada) y el primer paquete ya es inválido. Apoyos: kicks a los 4-6 s del login, probes con NaN justo antes, y que quieto con física OFF nunca lo dispara. Prueba: `goto` de 20 bloques **sin apagar física nunca** (ON desde spawn) — si así no hay kick, la hipótesis queda confirmada.
2. **Salto/giro brusco en `gotoSimple`:** `lookAt` + `forward` + `jump` en el mismo tick y giros de 180° al cambiar de destino pueden emitir yaw/pitch + posición que el validador de 1.16.5 rechaza en el borde. Apoyo: `floating too long` tras un salto. Prueba: mismo `goto` de 20 bloques en línea recta, sin salto (terreno plano) y sin giros.
3. **(Menos probable) Límites Spigot:** el multiplicador 10× es holgado y no hay `Moved too quickly!`; si fuera velocidad, el mensaje sería otro. Aun así, subir `moved-wrongly-threshold` no arreglaría un NaN.

## 5) Arreglo conservador propuesto (superado 2026-12-14)

> Superado por el fix de dependencias. La física ON estable no evitaba el `NaN`; solo lo hacía menos probable, porque los `entity_velocity` propios llegan de forma intermitente.

Mantener 1 proceso/systemd/loop parasimpático, pero: **física ON de forma estable desde el spawn** (no encender/apagar por tarea) y mover solo con `gotoSeguro`/`gotoSimple` **sin saltos innecesarios** (quitar `jump` automático salvo obstáculo real a 1 bloque), con validación `isFinite(pos)` antes de cada `lookAt`/`setControlState` y **espera de chunks + posición válida** antes del primer movimiento tras login/respawn. Si aun así hay kick, el siguiente paso es pathfinder completo (movimiento nativo de Mineflayer, que en 1.16.5 suele ser más tolerado por el validador que el walker manual).

Prueba mínima de validación: un `goto` de **20 bloques en terreno plano, sin salto**, con física estable ON — éxito = llega sin `kicked` y el probe muestra velocidad continua sin NaN. Si esa prueba pasa, se reintroduce el apagado de física solo entre tareas largas en calma, nunca a mitad de un trayecto.

## Evidencia clave (resumen)

- Kicks: 09:19:37, 09:20:30, 09:21:22 CST y siguientes — `login OK → pelea/refugio/chop → kicked invalid_player_movement` a los 4-6 s del login, en spawn.
- Variante: 09:41:19 `kicked for floating too long!` / `Flying is not enabled`.
- Probes: `phys true` con saltos de posición entre ticks y `pos NaN NaN NaN` inmediatamente antes del kick.
- Stack: mineflayer 3.18.0, minecraft-protocol 1.68.0 con minecraft-data 3.120.0 anidado (causa raíz; con el fix, 3.78.0), minecraft-data 2.75.0 en el nivel superior, pathfinder 1.10.0; Paper 1.16.5, Java 8.
- Config: `moved-wrongly-threshold 0.0625`, `moved-too-quickly-multiplier 10.0` (por defecto, holgado).


## Resultado de la aplicación del arreglo (2026-12-13)

**Cambios en `viewer.js`:**
- `conFisica()`: ya no apaga la física en `finally` (solo `clearControlStates()` + `pathfinder.setGoal(null)`; la serialización por `colaMov` se mantiene). La física se enciende **una vez, estable**, tras `waitForChunksToLoad()` en el primer spawn y tras `waitForChunksToLoad()` + posición finita en `respawn`.
- `gotoSimple()`: guarda `posFinita()` (destino y posición actuales) antes de emitir cualquier `lookAt`/`setControlState`; si no es finita aborta con log. Salto **sin automático**: `jump` solo si hay bloque sólido real a 1 bloque frente al bot.
- Bug lateral corregido: `enPeligro()` llamaba `bot.isPhysicsEnabled()` (no existe en Mineflayer 3.18) y el escape caía con `isPhysicsEnabled is not a function` dejando al bot sin aire; ahora usa la propiedad `bot.physicsEnabled`.

**Prueba mínima (goto ~20 bloques en llano, hacia el este desde (-0.7,67,108) hacia (19,67,108)):**
- cmd #421/#422: avanzó a (8.7,68,108) — **9.4 bloques reales** — sin `kicked/invalid_player_movement` nuevo en `viewer.log` ni en `latest.log` durante el trayecto, y **sin `pos NaN`** en probes (antes del arreglo el kick llegaba a los 4-6 s con NaN).
- No llegó al destino en el timeout (walker conservador/lento en terreno con desnivel); la segunda orden quedó en cola del plan. Éxito parcial honesto: **sin kick** y con desplazamiento real, pero el walker manual sigue lento.
- Estado final: Paper :25565 (sin tocar mundo `forest`), viewer :3000 = 200, API :3100 responde, `state.json` fresco, `physOn=true` estable. El bucle anterior de login→kick cada ~45 s desapareció durante la prueba (~2 min de movimiento + calma).

**Decisión:** NO se reintroduce el apagado de física entre tareas por ahora (solo se haría tras otra prueba específica). Si se requiere movimiento sostenido más rápido/confiable, el siguiente paso documentado es pathfinder completo, a probar aparte.


## Pathfinder completo — prueba comparativa (2026-12-13, OK limpio)

Implementada la accion `goto_pf` en `viewer.js` (ruta nueva, reversible; `goto`/`gotoSimple` intactos): `Movements(bot)` con `canDig=false` (solo caminar en llano), `bot.pathfinder.goto(new goals.GoalNear(x,y,z,range))`, todo dentro de `conFisica` (serializado por `colaMov`), guarda `posFinita()` antes/durante, timeout duro 90 s con `withTimeout` y `setGoal(null)` en `finally`. Nota: `Movements` loguea un aviso cosmético (`blocksByName` undefined al construirlo) pero el goto funciona; queda para pulir si se promueve.

**Prueba:** `goto_pf` hacia (27,65,105) desde ~(6.7,65.4,105.3), ~20 bloques al este en llano/bosque cercano, timeout 90 s.
- Resultado del bot: `goto_pf ok en (26, 65, 105) (13.7s)`. Distancia real recorrida **19.9 bloques** (llegó dentro del rango).
- **Kick: NO** — contador de `kicked` en `viewer.log` se mantuvo en 25 (sin entradas nuevas), sin `invalid_player_movement` en `latest.log` durante el trayecto. **NaN: NO** — probes con posición continua y finita.
- Comparación vs walker manual: **13.7 s / ~20 b (~1.5 b/s)** contra **9.4 b / 30 s (~0.31 b/s)** del walker en la prueba anterior — pathfinder fue ~5× más rápido y llegó al destino.
- Incidente menor previo en la misma sesión: el primer intento falló por `conTimeout is not defined` (helper local del spawn usado fuera de ámbito); se corrigió a `withTimeout` (global) y la segunda corrida salió limpia. Sin kick tampoco en el intento fallido (el bot solo se desplazó 6.2 b).

**Decisión:** `goto_pf` queda **disponible como opción** (no se promueve en silencio a motor por defecto: fue **1 solo trayecto** limpio; antes de promoverlo como `goto` por defecto se recomienda una segunda corrida en otro tramo/orientación). El walker manual sigue siendo el motor por defecto de `goto`/`gotoSimple`/`follow`/`chop`. No se reactivó el apagado de física entre tareas.

## Pathfinder — 2ª corrida y promoción (2026-12-13)

> Pendiente de confirmar (2026-12-14): las dos corridas limpias se hicieron antes de conocer la causa raíz. Como el `NaN` era intermitente, no prueban que el problema no vuelva a pasar. La memoria del proyecto indica que `mineflayer-pathfinder` se quitó, y el `package.json` todavía lo incluye. Hay que confirmar el estado actual antes de mantener la promoción.

Segunda corrida `goto_pf` en **otra orientación (oeste)**, ~20-25b en llano/bosque: `goto_pf (-30,72,112)` desde (-8.4,72,112.3) → `goto_pf ok en (-30, 73, 111) (7.5s)`, distancia ~21b, **sin kick nuevo** (contador se mantuvo en 26) y **sin NaN**. Comparación: 1ª corrida este ~20b en 13.7s (1.5 b/s) y walker manual 9.4b/30s sin llegar (~0.3 b/s).

**Decisión: PROMOVIDO.** Dos trayectos limpios en orientaciones opuestas (este y oeste) sin kick/NaN justifican promover pathfinder a motor por defecto, de forma limpia y reversible:
- `goto` y `goto_pf` comparten la misma rama pathfinder (GoalNear + Movements `canDig=false`, dentro de `conFisica`, guarda `posFinita`, timeout duro, `setGoal(null)` en `finally`).
- Fallback explícito intacto: acción `goto_simple` (walker manual `gotoSeguro`/`gotoSimple`).
- No se reactivó el apagado de física entre tareas. Aviso cosmético `Movements blocksByName` sigue apareciendo al construir `Movements` pero no afecta el movimiento; queda documentado, no se tocó en esta corrida.

## Prueba aislada kick-test.js (2026-12-13, verificado vs control)

Script copiado a `minecraft/cam/viewer/kick-test.js` (sintaxis OK, dependencias locales mineflayer 3.18). Una corrida por modo, usuarios `EmberCamTest` (verificado) y `EmberCamTest2` (control); Paper forest arriba, viewer detenido (no se toco `viewer.js`).

- **Modo verificado** (`kick-log-verificado-1797186252753.jsonl`): spawn en (10.5,71,107.5) con `fisica:false`; durante 30 s el suelo bajo los pies fue sólido (`grass_block`), pero **`onGround=false` todo el rato** → nunca alcanzó `suelo_ok` (necesita 2 s seguidos con onGround) → `suelo_no_verificado` y fin **sin encender física**. Sin `kicked`/`end`. Es decir: no prueba que la verificación evite el kick al encender, porque nunca llegó a encenderla — con física OFF, `onGround` no se vuelve true en este spawn.
- **Modo control** (`kick-log-control-1797186300306.jsonl`): spawn en (-5.5,69,105.5) ya con `onGround=true`; `fisica_on` a los 3925 ms; 3 s de observación (61 pasos/50 ms) con pos/vel/yaw/pitch finitos, `onGround=true`, suelo sólido; fin `observacion_completa`, **sin kicked/end y sin NaN**. El control **no reprodujo** el kick en esta corrida quieta (solo encender y quedarse parado); el kick histórico entra al **moverse** (chop/goto/pelear), no solo al encender en quieto.
> Actualización (2026-12-14): el script ya no exige `onGround` para verificar el suelo (commit `d9d3b2a`). Con el override, la corrida verificada pasó la verificación, encendió la física 3 s y no tuvo expulsión (`kick-log-verificado-1797227849526.jsonl`).

- **Veredicto:** (a) la verificación suelo+onGround+2s **no quedó validada como evitación del kick** (en verificado nunca se cumplió onGround con física OFF, abortó antes de encender); (b) el control quieto **tampoco reprodujo** el kick. La prueba aísla que encender en quieto con suelo/onGround es estable 3 s, pero el disparador sigue siendo el primer movimiento.
- **Cambio mínimo propuesto para el viewer (sin aplicar en esta tarea):** en spawn/respawn, antes del primer movimiento con posibilidad de kick, esperar bloque sólido bajo los pies + posición finita + chunks cargados; tratar `onGround` con física OFF como no confiable (no exigirlo 2 s con física apagada). La verificación útil sería: suelo sólido + pos finita → encender → **primer paso corto** (`goto_simple` 1-2 bloques) y recién ahí moverse en serio. Re-verificar después la función de tierra (`recolectar_tierra` 0→objetivo) en una ventana con spawn estable.
