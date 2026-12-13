# Diagnóstico kick invalid_player_movement — EmberCam (Paper 1.16.5 + Mineflayer 3.18)

> Resumen corto: el kick no es por ir rápido, es por encender la física “en frío” tras spawn/reinicio y mover desde una entidad aún no sincronizada (a veces NaN). La sonda mostró `pos NaN NaN NaN` segundos antes del kick y un `floating too long` como variante. Arreglo propuesto: física estable ON desde el spawn, sin encender/apagar por tarea, sin saltos/giros bruscos, validar posición finita antes de moverse. Prueba mínima: un `goto` de 20 bloques en llano sin kick.

## Hipótesis ordenadas (continuación)

1. **(Más probable) Encendido de física en frío tras spawn/respawn:** con física OFF el servidor mantiene al jugador en una posición autoritativa; al encenderla, Mineflayer calcula el primer movimiento desde una entidad recién creada/re-sincronizada (a veces NaN o teletransportada) y el primer paquete ya es inválido. Apoyos: kicks a los 4-6 s del login, probes con NaN justo antes, y que quieto con física OFF nunca lo dispara. Prueba: `goto` de 20 bloques **sin apagar física nunca** (ON desde spawn) — si así no hay kick, la hipótesis queda confirmada.
2. **Salto/giro brusco en `gotoSimple`:** `lookAt` + `forward` + `jump` en el mismo tick y giros de 180° al cambiar de destino pueden emitir yaw/pitch + posición que el validador de 1.16.5 rechaza en el borde. Apoyo: `floating too long` tras un salto. Prueba: mismo `goto` de 20 bloques en línea recta, sin salto (terreno plano) y sin giros.
3. **(Menos probable) Límites Spigot:** el multiplicador 10× es holgado y no hay `Moved too quickly!`; si fuera velocidad, el mensaje sería otro. Aun así, subir `moved-wrongly-threshold` no arreglaría un NaN.

## 5) Arreglo conservador propuesto (sin aplicar aún)

Mantener 1 proceso/systemd/loop parasimpático, pero: **física ON de forma estable desde el spawn** (no encender/apagar por tarea) y mover solo con `gotoSeguro`/`gotoSimple` **sin saltos innecesarios** (quitar `jump` automático salvo obstáculo real a 1 bloque), con validación `isFinite(pos)` antes de cada `lookAt`/`setControlState` y **espera de chunks + posición válida** antes del primer movimiento tras login/respawn. Si aun así hay kick, el siguiente paso es pathfinder completo (movimiento nativo de Mineflayer, que en 1.16.5 suele ser más tolerado por el validador que el walker manual).

Prueba mínima de validación: un `goto` de **20 bloques en terreno plano, sin salto**, con física estable ON — éxito = llega sin `kicked` y el probe muestra velocidad continua sin NaN. Si esa prueba pasa, se reintroduce el apagado de física solo entre tareas largas en calma, nunca a mitad de un trayecto.

## Evidencia clave (resumen)

- Kicks: 09:19:37, 09:20:30, 09:21:22 CST y siguientes — `login OK → pelea/refugio/chop → kicked invalid_player_movement` a los 4-6 s del login, en spawn.
- Variante: 09:41:19 `kicked for floating too long!` / `Flying is not enabled`.
- Probes: `phys true` con saltos de posición entre ticks y `pos NaN NaN NaN` inmediatamente antes del kick.
- Stack: mineflayer 3.18.0, minecraft-protocol 1.68.0, minecraft-data 2.75.0, pathfinder 1.10.0; Paper 1.16.5, Java 8.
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

Segunda corrida `goto_pf` en **otra orientación (oeste)**, ~20-25b en llano/bosque: `goto_pf (-30,72,112)` desde (-8.4,72,112.3) → `goto_pf ok en (-30, 73, 111) (7.5s)`, distancia ~21b, **sin kick nuevo** (contador se mantuvo en 26) y **sin NaN**. Comparación: 1ª corrida este ~20b en 13.7s (1.5 b/s) y walker manual 9.4b/30s sin llegar (~0.3 b/s).

**Decisión: PROMOVIDO.** Dos trayectos limpios en orientaciones opuestas (este y oeste) sin kick/NaN justifican promover pathfinder a motor por defecto, de forma limpia y reversible:
- `goto` y `goto_pf` comparten la misma rama pathfinder (GoalNear + Movements `canDig=false`, dentro de `conFisica`, guarda `posFinita`, timeout duro, `setGoal(null)` en `finally`).
- Fallback explícito intacto: acción `goto_simple` (walker manual `gotoSeguro`/`gotoSimple`).
- No se reactivó el apagado de física entre tareas. Aviso cosmético `Movements blocksByName` sigue apareciendo al construir `Movements` pero no afecta el movimiento; queda documentado, no se tocó en esta corrida.
