const _trace = console.trace
console.trace = (...a) => { if (!String(a[0]).includes('deprecated')) _trace(...a) }
const fs = require('fs');
const http = require('http');
const crypto = require('crypto');
const API_PORT = Number(process.env.API_PORT || 3100);
const mineflayer = require('mineflayer');
const { mineflayer: mineflayerViewer } = require('prismarine-viewer');
const { pathfinder, Movements, goals } = require('mineflayer-pathfinder');

const VIEW_PORT = Number(process.env.VIEW_PORT || 3000);
// SEGURIDAD: prismarine-viewer hace http.listen(port) en TODAS las interfaces.
// Interceptamos Server.listen SOLO para el puerto de la camara (3000) y lo atamos a 127.0.0.1.
// Sin tocar node_modules. El resto de puertos (3100 API, 3001 panel) ya nacen en loopback.
(function atarCamaraALoopback() {
  const origListen = http.Server.prototype.listen;
  http.Server.prototype.listen = function (...args) {
    const primero = args[0];
    const esPuertoCamara = (primero === VIEW_PORT);
    const sinHost = (typeof args[1] !== 'string');
    if (esPuertoCamara && sinHost) {
      args.splice(1, 0, '127.0.0.1'); // listen(port, '127.0.0.1', ...)
      console.log('[cam] viewer atado a 127.0.0.1:' + VIEW_PORT + ' (seguridad)');
    }
    return origListen.apply(this, args);
  };
})();
const STATE_FILE = require('path').join(__dirname, '..', 'state.json');
const CMD_FILE = require('path').join(__dirname, '..', 'cmd.json');
const LOG_NAMES = ['oak_log','birch_log','spruce_log','jungle_log','acacia_log','dark_oak_log'];
const sleep = ms => new Promise(r=>setTimeout(r,ms));
function withTimeout(p, ms) { return Promise.race([p, sleep(ms).then(()=>{ throw new Error('timeout'); })]); }
function countItem(bot, names) { return bot.inventory.items().filter(i=>names.includes(i.name)).reduce((a,i)=>a+i.count,0); }
function findItem(bot, names) { return bot.inventory.items().find(i=>names.includes(i.name)); }
const COMIDA = ['bread','cooked_beef','cooked_porkchop','cooked_chicken','apple','carrot','baked_potato','cooked_mutton','melon_slice','beef','porkchop'];
function comidaEnInventario(bot) { try { return findItem(bot, COMIDA) || null; } catch(e) { return null; } }
// Tierra colocable para refugio/subir: SOLO los bloques que el pilar/place usan.
// En 1.16.5 la tierra (dirt) se pica a MANO (sin pico): bot.dig tarda mas pero funciona.
const TIERRA_NOMBRES = ['dirt', 'grass_block'];
const TIERRA_OBJETIVO = 32;      // reserva por defecto del dueno
const TIERRA_REFUGIO_MIN = 16;   // minimo basal antes del pilar nocturno
function contarTierra(bot) { try { return countItem(bot, TIERRA_NOMBRES); } catch(e) { return 0; } }
function sueloTransitable(bot, pos) {
  try {
    if (!pos) return false;
    const base = bot.blockAt(pos.clone().floored());
    if (!base || base.boundingBox !== 'block') return false;
    if (/water|lava|fire/.test(base.name)) return false;
    const arriba = bot.blockAt(base.position.clone().offset(0, 1, 0));
    const cabeza = bot.blockAt(base.position.clone().offset(0, 2, 0));
    return !!(arriba && arriba.boundingBox === 'empty' && cabeza && cabeza.boundingBox === 'empty');
  } catch(e) { return false; }
}
const RESULT_FILE = require('path').join(__dirname, '..', 'result.json');
const HIST_FILE = require('path').join(__dirname, '..', 'history.jsonl');
const registrar = (evento) => { try { fs.appendFileSync(HIST_FILE, JSON.stringify({t:Date.now(), ...evento}) + '\n'); } catch(e) {} };
const INBOX_FILE = require('path').join(__dirname, '..', 'inbox.jsonl');
const TRUSTED_PLAYER = 'gandhyman';
// Estado del loop parasimpático (se publica en state.json como `parasimpatico`).
let paraEstado = { activa: false, tarea: 'ninguna', ultimoLog: '' };
// --- MODO DEBUG OP (solo pruebas locales): OP + invulnerable reversibles ---
// Se activa con la accion debug_op y se apaga con debug_off. El OP se concede por la
// consola del servidor (FIFO paper-console.fifo, el mismo canal de ember-stop.sh);
// si el FIFO no existe (viewer standalone), se concede escribiendo server116/ops.json
// SOLO si encontramos el UUID offline en usercache.json (nunca inventar UUIDs).
let debugModo = { activo: false, desde: 0, invulnerable: false, opAplicado: false };
function leerId(p){ try { return JSON.parse(fs.readFileSync(p,'utf8')).id ?? 0; } catch(e) { return 0; } }
// Arranque (orden de Francisco): un comando pendiente tras reiniciar se marca INTERRUMPIDO
// en result.json, para que el cerebro replanifie. Nunca repetir un batch ya lanzado.
const LAST_FILE = require('path').join(__dirname, '..', 'last_cmd_id.txt');
const leerUltimo = () => {
  let s = 0;
  try { s = Number(fs.readFileSync(LAST_FILE, 'utf8')) || 0; } catch(e) {}
  return Math.max(leerId(RESULT_FILE), s);
};
let cmdId = leerUltimo();
(function marcarInterrumpidoSiPendiente() {
  const pendiente = leerId(CMD_FILE);
  if (pendiente > cmdId) {
    try {
      fs.writeFileSync(RESULT_FILE, JSON.stringify({
        id: pendiente,
        results: [{ action: 'reinicio', result: 'error: interrumpido por reinicio del viewer' }],
        t: Date.now()
      }));
      console.log('[cam] arranque: comando pendiente #' + pendiente + ' marcado interrumpido (sin repetir)');
    } catch(e) { console.error('[cam] marcar interrumpido fallo:', e.message); }
    cmdId = pendiente;
  }
})();

function mcDataOf(bot) { return require('minecraft-data')(bot.version || '1.16.5'); }
// Rastro para el mapa del panel: ultimas 100 posiciones + destino del ultimo goto + atascado.
const trail = []; let lastPosKey = '', lastMoveT = Date.now(), gotoDestino = null; let atascado = false;
let ultimaPos = null; // ultima posicion conocida: sobrevive a la muerte (entity puede ser null al morir)
function writeState(bot) {
  try {
    const p = bot.entity?.position;
    if (bot.entity?.position) ultimaPos = bot.entity.position.clone();
    if (p) {
      const key = `${Math.round(p.x)},${Math.round(p.y)},${Math.round(p.z)}`;
      trail.push({t:Date.now(), x:+p.x.toFixed(1), y:+p.y.toFixed(1), z:+p.z.toFixed(1)});
      if (trail.length > 100) trail.shift();
      if (key !== lastPosKey) { lastPosKey = key; lastMoveT = Date.now(); atascado = false; }
      else if (gotoDestino && bot.physicsEnabled && (Date.now()-lastMoveT > 5000)) atascado = true;
      else if (!gotoDestino || !bot.physicsEnabled) atascado = false;
    }
    const nearby = {};
    const md = mcDataOf(bot);
    const interesting = ['diamond_ore','iron_ore','gold_ore','coal_ore','oak_log','birch_log','spruce_log','lava','water'];
    for (const n of interesting) {
      try { const id = md.blocksByName[n]?.id; if (id!=null) nearby[n] = bot.findBlocks({matching:id, maxDistance:16, count:3}).map(v=>`${Math.round(v.x)},${Math.round(v.y)},${Math.round(v.z)}`); } catch(e){}
    }
    const players = Object.values(bot.players).filter(x=>x.username!==bot.username).map(x=>({name:x.username, pos: x.entity ? `${Math.round(x.entity.position.x)},${Math.round(x.entity.position.y)},${Math.round(x.entity.position.z)}` : '?'}));
    const state = {
      t: Date.now(), pos: p ? {x:Math.round(p.x*10)/10, y:p.y, z:Math.round(p.z*10)/10} : null,
      hp: bot.health, food: bot.food, moving: bot.pathfinder.isMoving(),
      tierra: contarTierra(bot),
      inv: bot.inventory.items().map(i=>`${i.name}x${i.count}`),
      nearby, players, timeOfDay: bot.time?.timeOfDay,
      trail: trail.slice(-100), gotoDestino, atascado,
      physOn: !!bot.physicsEnabled, escapando,
      cola: (globalThis.__colaRef ? globalThis.__colaRef() : { pendientes: 0, ejecutando: false, necesitaReplan: false, planIdActual: 0 }),
      parasimpatico: { activa: !!paraEstado.activa, tarea: paraEstado.tarea, ultimoLog: paraEstado.ultimoLog },
      debug: { activo: !!debugModo.activo, invulnerable: !!debugModo.invulnerable, opAplicado: !!debugModo.opAplicado, desde: debugModo.desde || 0 }
    };
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 1));
    return state;
  } catch(e) { return null; }
}

// Fisica apagada por defecto (confirmado en vivo: con fisica on, Paper patea
// invalid_player_movement; con off, minutos sin una desconexion).
// TODA accion que mueva al bot pasa por conFisica, SERIALIZADA en una cola:
// batch del cron y escape de peligro nunca pelean por los controles a la vez.
// FIX bot quieto: waitForChunksToLoad() puede colgar si el cliente nunca recibe
// el paquete de manifestacion de chunk. Toda espera de chunks lleva timeout duro (3s)
// y sigue ejecutando: si conFisica nunca corre fn(), gotoSimple jamas camina.
let colaMov = Promise.resolve();
let escapando = false;
let movEpoca = 0; // subir el numero = cancelar lo que este en curso o encolado
let movPendientes = 0; // trabajos de conFisica esperando/en curso (watchdog de cola)
let movUltimoFin = Date.now(); // ultimo fin de trabajo (nace en ahora: el watchdog no dispara en falso)
function cancelarMovimiento(bot) {
  movEpoca++;
  try { bot.clearControlStates(); } catch(e) {}
  try { bot.pathfinder.setGoal(null); } catch(e) {}
}
async function esperarChunks(bot, ms = 3000) {
  try { await Promise.race([bot.waitForChunksToLoad(), new Promise(r => setTimeout(r, ms))]); } catch(e) {}
}
let movEnCurso = 0; // trabajos de conFisica esperando/en curso (watchdog de cola, punto 5)
function conFisica(bot, fn, ms = 25000) {
  const epoca = movEpoca;
  movEnCurso++;
  const p = colaMov.then(async () => {
    if (movEpoca !== epoca) throw new Error('cancelado');
    await esperarChunks(bot, 3000);
    // CONTENCION (no arreglo): fisica OFF por defecto. Encenderla por tarea disparaba
    // invalid_player_movement incluso quieto. Sin fisica el bot no camina; la cola
    // igual avanza por timeouts (goto_pf expira solo, jump/step no bloquean).
    try {
      return await withTimeout(Promise.resolve().then(fn), ms); // un trabajo nunca bloquea la cola
    } catch (e) {
      if (e.message === 'timeout') movEpoca++; // corta lo que siga vivo de ese trabajo
      throw e;
    } finally {
      try { bot.clearControlStates(); } catch(e) {}
      try { bot.pathfinder.setGoal(null); } catch(e) {}
      // fisica se mantiene OFF (contencion); los timeouts de conFisica protegen la cola
    }
  });
  colaMov = p.catch(() => {});
  p.finally(() => { movEnCurso = Math.max(0, movEnCurso - 1); movUltimoFin = Date.now(); }).catch(()=>{});
  return p;
}
// Red de seguridad: si hay trabajo en curso pero ninguno termina en 60s, se abandona la cola.
setInterval(() => {
  try {
    if (movEnCurso > 0 && Date.now() - movUltimoFin > 60000) {
      console.error('[cam] watchdog cola: sin fin de trabajo en 60s con', movEnCurso, 'en curso — reseteando colaMov y subiendo epoca');
      colaMov = Promise.resolve();
      movEpoca++;
      try { if (apiBot) { apiBot.clearControlStates(); apiBot.pathfinder.setGoal(null); } } catch(e) {}
    }
  } catch(e) {}
}, 15000);
const gotoSeguro = (bot, destino, radio, timeoutMs) =>
  conFisica(bot, () => gotoSimple(bot, destino, radio, timeoutMs));

// --- REFLEJO DE PELIGRO (vive en el bot, no en el cron de 120s) ---
// Ahogarse tarda ~15s: el evento 'breath'/'health' reacciona en este proceso al instante.
const LIQUIDO = /water|lava/;
const FUEGO = /fire/;
function bloqueEn(bot, dy) {
  try {
    if (!bot.entity || !bot.entity.position) return '';
    const p = bot.entity.position.clone(); p.y += dy; p.floored();
    return bot.blockAt(p)?.name ?? '';
  } catch(e) { return ''; }
}
function enPeligro(bot) {
  if (!bot.entity?.position) return null; // guarda: sin entidad no hay offset que tronar
  if (!bot.physicsEnabled) return null; // Mineflayer 3.18: propiedad physicsEnabled (no metodo isPhysicsEnabled)
  const pies = bloqueEn(bot, 0);
  const cabeza = bloqueEn(bot, 1.6);
  const liquido = LIQUIDO.test(pies) || LIQUIDO.test(cabeza) ? (LIQUIDO.test(pies) ? pies : cabeza) : null;
  const fuego = FUEGO.test(pies) || FUEGO.test(cabeza);
  const sinAire = bot.oxygenLevel != null && bot.oxygenLevel < 6; // antes <20: en spawn respiro 19 disparaba escape+fisica -> kick
  const motivos = [];
  if (liquido) motivos.push('liquido:' + liquido);
  if (fuego) motivos.push('fuego');
  if (sinAire) motivos.push('aire(' + bot.oxygenLevel + ')');
  if (!motivos.length) return null;
  return { liquido: !!liquido, fuego, sinAire, motivo: motivos.join('+') };
}
async function subirDelAgua(bot, timeoutMs = 10000) {
  const fin = Date.now() + timeoutMs;
  bot.setControlState('jump', true);
  try {
    while (Date.now() < fin && /water/.test(bloqueEn(bot, 1.6))) {
      await new Promise(r => setTimeout(r, 100));
    }
  } finally {
    bot.setControlState('jump', false);
  }
}
function sueloSeguro(bot, radio = 8) {
  return bot.findBlock({
    maxDistance: radio,
    matching: b => {
      if (!b || b.boundingBox !== 'block' || LIQUIDO.test(b.name) || FUEGO.test(b.name)) return false;
      const arriba = bot.blockAt(b.position.offset(0, 1, 0));
      return !!arriba && arriba.boundingBox === 'empty' && !LIQUIDO.test(arriba.name);
    }
  });
}
async function escapar(bot) {
  if (!bot.entity?.position) return 'ok'; // entre respawns: nada que escapar, nunca offset sobre null
  if (!enPeligro(bot)) return 'ok';
  return conFisica(bot, async () => {
    if (!bot.entity) return 'error: sin entidad (respawn en curso)';
    if (/water/.test(bloqueEn(bot, 0)) || /water/.test(bloqueEn(bot, 1.6))) {
      await subirDelAgua(bot);
    }
    if (!bot.entity) return 'error: sin entidad tras subir del agua';
    const suelo = sueloSeguro(bot);
    if (!suelo) return 'error: sin suelo seguro cerca';
    const destino = suelo.position.clone(); destino.x += 0.5; destino.z += 0.5; destino.y += 1;
    return gotoSimple(bot, destino, 1, 15000);
  });
}
async function reflejo(bot) {
  if (escapando) return;
  if (!bot.entity || !bot.entity.position) return; // entre respawns: no hay nada que escapar (evita null.offset)
  if (!enPeligro(bot)) return;
  escapando = true;
  abortarMov = true; // corta cualquier goto/batch en curso para escapar ya
  const peligro = enPeligro(bot);
  try {
    console.log('[cam] REFLEJO peligro:', peligro ? peligro.motivo : '?', '— escapando');
    registrar({tipo:'peligro', motivo: peligro ? peligro.motivo : '?', pos: ultimaPos ? {x:+ultimaPos.x.toFixed(1), y:+ultimaPos.y.toFixed(1), z:+ultimaPos.z.toFixed(1)} : null});
    const r = await escapar(bot);
    console.log('[cam] escape resultado:', r);
  } catch (e) { console.error('[cam] escape fallo:', e.message); }
  finally { escapando = false; }
}
let abortarMov = false; // el escape la enciende: gotoSimple la revisa cada vuelta y corta al instante
function posFinita(bot) {
  try {
    const p = bot.entity?.position;
    return !!(p && Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.z));
  } catch(e) { return false; }
}
async function gotoSimple(bot, destino, radio = 1.5, timeoutMs = 15000) {
  if (!destino || !Number.isFinite(destino.x) || !Number.isFinite(destino.y) || !Number.isFinite(destino.z)) {
    console.log('[cam] gotoSimple abortado: destino no finito', destino);
    return 'error: destino_no_finito';
  }
  if (!posFinita(bot)) {
    console.log('[cam] gotoSimple abortado: posicion no finita (sin emitir controles)');
    return 'error: posicion_no_finita';
  }
  const ep = movEpoca; // cancelacion por epoca: si el cerebro ordena, este bucle corta solo
  gotoDestino = {x: destino.x, y: destino.y, z: destino.z};
  const fin = Date.now() + timeoutMs; let ok = false;
  while (Date.now() < fin) {
    if (movEpoca !== ep) { /* orden nueva del cerebro: abortar este trayecto */ break; }
    if (abortarMov) { abortarMov = false; break; } // prioridad al escape en curso
    if (!posFinita(bot)) { console.log('[cam] gotoSimple abortado a mitad: posicion no finita'); break; }
    const pos = bot.entity.position;
    if (pos.distanceTo(destino) <= radio) { ok = true; break; }
    await bot.lookAt(destino);
    const dir = destino.clone().minus(pos); dir.y = 0;
    const len = Math.hypot(dir.x, dir.z); if (len < 0.01) break; dir.x/=len; dir.z/=len;
    const delante = bot.blockAt(pos.plus(dir.scaled(0.7)).floored());
    // Peligro en ruta: no caminar sobre cactus/fuego/lava/rosa marchita/arbusto de bayas.
    const PELIGRO = /sweet_berry_bush|cactus|fire|magma|lava|wither_rose/;
    const delanteBloque = delante;
    const piesBloque = bot.blockAt(pos.floored());
    const peligro = [delanteBloque, piesBloque].find(b => b && PELIGRO.test(b.name));
    if (peligro) {
      try { bot.clearControlStates(); } catch(e) {}
      gotoDestino = null;
      return `error: peligro_en_ruta ${peligro.name} en ${peligro.position.x},${peligro.position.y},${peligro.position.z}`;
    }
    bot.setControlState('forward', true);
    // Sin salto automatico: solo si hay bloque solido REAL a 1 bloque frente al bot
    // (misma guarda que el obstaculo). Evita paquetes de salto/giro que disparan el kick.
    let obstaculoReal = false;
    try {
      const dirN = destino.clone().minus(pos); dirN.y = 0;
      const lenN = Math.hypot(dirN.x, dirN.z);
      if (lenN > 0.01) {
        dirN.x /= lenN; dirN.z /= lenN;
        const frente = bot.blockAt(pos.plus(dirN.scaled(1.0)).floored());
        obstaculoReal = !!(frente && frente.boundingBox === 'block');
      }
    } catch(e) { obstaculoReal = false; }
    bot.setControlState('jump', obstaculoReal);
    await sleep(200);
  }
  try { bot.clearControlStates(); } catch(e) {}
  gotoDestino = null;
  return ok ? `goto_simple ok en ${bot.entity.position.floored()}` : `error: timeout goto_simple en ${bot.entity.position.floored()}, destino ${destino}`;
}

// --- RECOLECCION DE TIERRA (reserva para refugio/subir) ---
// Objetivo por defecto 32 (o el que pida el dueno). Scan determinista radio 24
// (luego 40), prioriza superficie alcanzable (sin picar bajo tierra ni a traves
// de roca; destino transitable y sin agua/lava/fuego). Por bloque: goto (pathfinder
// por gotoSeguro de un solo paso aqui para no reentrar en la cola), canDigBlock,
// picado con timeout duro y paso corto para recoger el item. Respeta muerte/respawn
// (posFinita) y devuelve conteo final o error claro. En 1.16.5 dirt se pica a mano.
async function recolectarTierra(bot, opts = {}) {
  const objetivo = Math.max(0, Math.floor(Number(opts.objetivo ?? TIERRA_OBJETIVO) || TIERRA_OBJETIVO));
  const maxIntentos = Math.max(1, Math.floor(Number(opts.maxIntentos ?? 40) || 40));
  const logT = (m) => console.log('[tierra]', m);
  if (!posFinita(bot)) { logT('sin posicion valida'); return 'error: sin_posicion'; }
  let actual = contarTierra(bot);
  logT('inicio: tierra=' + actual + ' objetivo=' + objetivo);
  if (actual >= objetivo) return `ok ${actual} bloques (ya en objetivo)`;

  const md = (() => { try { return mcDataOf(bot); } catch(e) { return null; } })();
  if (!md?.blocksByName) { logT('sin minecraft-data'); return 'error: sin_datos'; }
  const ids = TIERRA_NOMBRES.map(n => md.blocksByName[n]?.id).filter(id => id != null);
  if (!ids.length) { logT('sin ids de tierra en minecraft-data'); return 'error: sin_datos'; }

  const buscarCandidatos = (radio) => {
    try {
      const pos = bot.entity.position;
      const sueloY = Math.floor(pos.y);
      const lista = bot.findBlocks({ matching: ids, maxDistance: radio, count: 64 }) || [];
      return lista
        .filter(bp => bp && Number.isFinite(bp.x) && Number.isFinite(bp.y) && Number.isFinite(bp.z))
        .filter(bp => bp.y >= sueloY - 2 && bp.y <= sueloY + 2) // superficie: +/-2 del suelo del bot
        .filter(bp => {
          try {
            const destino = bp.clone(); destino.x += 0.5; destino.z += 0.5; destino.y += 1;
            return sueloTransitable(bot, bp.clone().offset(0, -1, 0)) || sueloTransitable(bot, bp);
          } catch(e) { return false; }
        })
        .sort((a, b) => {
          const da = a.distanceTo(pos), db = b.distanceTo(pos);
          return da - db;
        });
    } catch(e) { return []; }
  };

  let intentos = 0;
  let picados = 0;
  while (actual < objetivo && intentos < maxIntentos) {
    if (!posFinita(bot) || bot.health == null || bot.health <= 0) { logT('congelado: muerte/respawn'); break; }
    let candidatos = buscarCandidatos(24);
    if (!candidatos.length) candidatos = buscarCandidatos(40);
    if (!candidatos.length) break;
    const bp = candidatos[0];
    intentos++;
    const bloque = bot.blockAt(bp);
    if (!bloque || !TIERRA_NOMBRES.includes(bloque.name)) continue;
    // Acercarse (pathfinder via gotoSeguro = walker; aqui un paso corto y controlado
    // por bloque para no vagar: destino = casilla del bloque, rango 2).
    const destino = bp.clone(); destino.x += 0.5; destino.z += 0.5; destino.y += 1;
    if (bot.entity.position.distanceTo(destino) > 4) {
      const r0 = await withTimeout(gotoSeguro(bot, destino, 2, 12000), 15000).catch(e => 'error: ' + e.message);
      try { bot.pathfinder.setGoal(null); } catch(e) {}
      if (!posFinita(bot)) break;
      if (String(r0).startsWith('error:')) { logT('no pude acercarme a ' + bp + ' (' + String(r0).slice(0, 60) + ')'); continue; }
    }
    const objetivoBloque = bot.blockAt(bp);
    if (!objetivoBloque || !TIERRA_NOMBRES.includes(objetivoBloque.name)) continue;
    if (!bot.canDigBlock(objetivoBloque)) { logT('fuera de alcance en ' + bp); continue; }
    const antes = contarTierra(bot);
    try {
      await withTimeout(bot.dig(objetivoBloque), 8000); // tierra a mano en 1.16.5
    } catch(e) {
      logT('picado fallo en ' + bp + ': ' + e.message);
      continue;
    }
    picados++;
    // Paso corto sobre el bloque picado para recoger el drop si quedo a mitad de camino.
    try {
      const pisar = bp.clone(); pisar.x += 0.5; pisar.z += 0.5; pisar.y += 1;
      await withTimeout(gotoSeguro(bot, pisar, 1, 4000), 6000).catch(()=>{});
      try { bot.pathfinder.setGoal(null); } catch(e) {}
    } catch(e) {}
    actual = contarTierra(bot);
    logT(`picado ${objetivoBloque.name} en ${bp} -> tierra=${antes}→${actual} (picados=${picados}, intentos=${intentos})`);
    try { writeState(bot); } catch(e) {}
  }
  actual = contarTierra(bot);
  logT(`fin: tierra=${actual} objetivo=${objetivo} picados=${picados} intentos=${intentos}`);
  if (actual >= objetivo) return `ok ${actual} bloques (objetivo ${objetivo})`;
  if (picados > 0) return `ok ${actual} bloques (parcial, objetivo ${objetivo})`;
  return `error: sin_tierra_util tras ${intentos} intentos (tierra=${actual})`;
}

// --- PROGRESION RAPIDA 1.16.5 (aldeas/granjas/Nether/End) ---
// Modulo separado para no inflar execCmd: se carga aqui, tras gotoSimple/recolectarTierra,
// y reutiliza exactamente los mismos helpers probados (gotoSeguro, conFisica, etc.).
let progresion665 = null;
try { progresion665 = require('./progresion.js'); } catch(e) { console.error('[cam] progresion.js no cargo:', e.message); }

// Escribe un comando en la consola de Paper via FIFO (misma via que ember-stop.sh).
// Devuelve true si el FIFO existia y la escritura no fallo.
function consolaPaper(cmd) {
  try {
    const fifo = require('path').join(__dirname, '..', '..', 'paper-console.fifo');
    if (!fs.existsSync(fifo) || !fs.statSync(fifo).isFIFO()) return false;
    fs.writeFileSync(fifo, String(cmd).trim() + '\n');
    return true;
  } catch(e) { console.error('[cam] consolaPaper fallo:', e.message); return false; }
}
function opsJsonDarOp(nombre) {
  // Respaldo directo a ops.json usando el UUID offline de usercache.json (sin inventar).
  try {
    const dirSrv = require('path').join(__dirname, '..', '..', 'server116');
    const uc = JSON.parse(fs.readFileSync(require('path').join(dirSrv, 'usercache.json'), 'utf8'));
    const hit = (Array.isArray(uc) ? uc : []).find(u => String(u.name || '').toLowerCase() === String(nombre).toLowerCase());
    if (!hit || !hit.uuid) return false;
    const opsPath = require('path').join(dirSrv, 'ops.json');
    let ops = [];
    try { ops = JSON.parse(fs.readFileSync(opsPath, 'utf8')); } catch(e) { ops = []; }
    if (!Array.isArray(ops)) ops = [];
    if (!ops.some(o => String(o.uuid || '').toLowerCase() === String(hit.uuid).toLowerCase())) {
      ops.push({ uuid: hit.uuid, name: hit.name || nombre, level: 4, bypassesPlayerLimit: true });
      fs.writeFileSync(opsPath, JSON.stringify(ops, null, 2));
    }
    return true;
  } catch(e) { console.error('[cam] opsJsonDarOp fallo:', e.message); return false; }
}
function aplicarEfectoDebug(bot, nombre, comando) {
  // El bot ejecuta el comando sobre si mismo via chat (requiere OP ya aplicado).
  try { bot.chat(String(comando)); return true; } catch(e) { console.error('[cam] ' + nombre + ' fallo:', e.message); return false; }
}
async function activarModoDebug(bot) {
  if (!bot.entity?.position) return 'error: sin_posicion';
  const nombre = bot.username;
  if (!/^[A-Za-z0-9_]{3,16}$/.test(String(nombre))) return 'error: username_invalido';
  debugModo.activo = true; debugModo.desde = Date.now();
  let opOk = consolaPaper('op ' + nombre);
  if (!opOk) opOk = opsJsonDarOp(nombre);
  debugModo.opAplicado = !!opOk;
  await sleep(600);
  // Invulnerabilidad reversible para pruebas: resistencia al dano (nivel 255 = inmunidad practica en 1.16.5).
  // Duracion larga (3600s = 3600 ticks? en comandos de efecto son segundos): se reaplica en debug_off limpiando.
  let invOk = false;
  if (opOk) {
    invOk = aplicarEfectoDebug(bot, 'resistance', 'effect give @s minecraft:resistance 3600 254 true');
    await sleep(400);
    // Curacion inmediata para que las pruebas no nazcan a 2 HP.
    aplicarEfectoDebug(bot, 'heal', 'effect give @s minecraft:instant_health 1 10 true');
    await sleep(300);
    aplicarEfectoDebug(bot, 'food', 'effect give @s minecraft:saturation 1 10 true');
    debugModo.invulnerable = !!invOk;
  }
  writeState(bot);
  return `ok debug_op op=${debugModo.opAplicado} invulnerable=${debugModo.invulnerable} usuario=${nombre}`;
}
async function desactivarModoDebug(bot) {
  let limpia = false;
  try {
    if (debugModo.activo) {
      aplicarEfectoDebug(bot, 'clear_resistance', 'effect clear @s minecraft:resistance');
      limpia = true;
      await sleep(300);
    }
  } catch(e) {}
  debugModo = { activo: false, desde: 0, invulnerable: false, opAplicado: false };
  writeState(bot);
  return `ok debug_off (efectos limpiados=${limpia}; el OP de ops.json se conserva a proposito para debug, quitalo con /deop en juego si quieres)`;
}

async function execCmd(bot, cmd) {
  const a = cmd.args || {};
  console.log(`[free] cmd #${cmd.id} ${cmd.action} ${JSON.stringify(a)}`);
  let result = 'ok';
  try {
    // Acciones de progresion (aldea/golem/hierro/granjas/tradeo/nether/end), serializadas por la cola.
    if (progresion665 && typeof progresion665.progresion665Action === 'function') {
      const rp = await progresion665.progresion665Action(bot, cmd);
      if (rp != null) { console.log(`[free] #${cmd.id} -> ${rp}`); return rp; }
    }
    if (cmd.action === 'debug_op') {
      result = await activarModoDebug(bot);
      return result; // ya viene con prefijo ok/error; el caller no lo re-envuelve
    } else if (cmd.action === 'debug_off') {
      result = await desactivarModoDebug(bot);
      return result;
    } else if (cmd.action === 'goto' || cmd.action === 'goto_pf') {
      // MOTOR POR DEFECTO (promovido 2026-12-13 tras 2 corridas limpias sin kick/NaN
      // en este y oeste, ~20b en 7.5-13.7s vs walker 9.4b/30s sin llegar).
      // Fallback explicito: accion 'goto_simple' (walker manual gotoSeguro/gotoSimple).
      // Serializado por conFisica (colaMov), fisica ON estable, guarda posFinita(),
      // timeout duro y setGoal(null) en finally. canDig=false: no picar para llegar.

      // PRUEBA PATHFINDER (comparativa, REVERSIBLE): no reemplaza goto/gotoSimple.
      // Serializado por conFisica (colaMov), fisica ON estable, guarda isFinite,
      // timeout duro y setGoal(null) en finally. Si truena -> rollback quitando esta rama.
      const { Vec3 } = require('vec3');
      if (!posFinita(bot)) throw new Error('posicion_no_finita');
      const destino = new Vec3(Number(a.x), Number(a.y ?? bot.entity.position.y), Number(a.z));
      if (!Number.isFinite(destino.x) || !Number.isFinite(destino.y) || !Number.isFinite(destino.z)) throw new Error('destino_no_finito');
      const rango = Number(a.range || 1.5);
      const msMax = Math.max(5000, Number(a.timeoutMs || 60000));
      const t0 = Date.now();
      result = await withTimeout(conFisica(bot, async () => {
        if (!posFinita(bot)) throw new Error('posicion_no_finita');
        try {
          const mv = new Movements(bot);
          mv.canDig = false; // no picar para llegar: solo caminar/saltar en llano
          bot.pathfinder.setMovements(mv);
        } catch(e) { console.log('[cam] goto_pf Movements aviso:', e.message); }
        const goal = new goals.GoalNear(destino.x, destino.y, destino.z, rango);
        gotoDestino = {x: destino.x, y: destino.y, z: destino.z};
        try {
          await bot.pathfinder.goto(goal);
          return 'goto_pf ok en ' + bot.entity.position.floored();
        } finally {
          try { bot.pathfinder.setGoal(null); } catch(e) {}
          try { bot.clearControlStates(); } catch(e) {}
          gotoDestino = null;
        }
      }, msMax + 5000), msMax).catch(e => { throw new Error('goto_pf timeout/err: ' + String(e.message || e).slice(0, 100)); });
      const dur = ((Date.now() - t0) / 1000).toFixed(1);
      if (String(result).startsWith('error:')) throw new Error('goto_pf ' + String(result).slice(0, 80) + ' (' + dur + 's)');
      try { bot.pathfinder.setGoal(null); } catch(e) {}
      result = String(result) + ' (' + dur + 's)';
    } else if (cmd.action === 'recolectar_tierra') {
      result = await recolectarTierra(bot, { objetivo: a.objetivo, maxIntentos: a.maxIntentos });
    } else if (cmd.action === 'goto_simple') {
      // FALLBACK (walker manual): movimiento corto a pie via gotoSeguro/gotoSimple (fisica ON estable).
      const { Vec3 } = require('vec3');
      const destino = new Vec3(Number(a.x), Number(a.y ?? bot.entity.position.y), Number(a.z));
      result = await gotoSeguro(bot, destino, Number(a.range || 1.5), Number(a.timeoutMs || 15000));
    } else if (cmd.action === 'stop') { try{ bot.clearControlStates(); }catch(e){} result='detenido'; }
    else if (cmd.action === 'jump') { result = await conFisica(bot, async () => { bot.setControlState('jump', true); await sleep(400); return 'salto'; }); }
    else if (cmd.action === 'look') { await bot.look(Number(a.yaw||0), Number(a.pitch||0), false); result='mirando'; }
    else if (cmd.action === 'follow') {
      // A pie (sin pathfinder): camina hacia el jugador hasta quedar a distancia, con timeout.
      const p = bot.players[a.player]?.entity; if (!p) throw new Error('jugador no visible');
      const dist = Number(a.dist||2);
      result = await conFisica(bot, async () => {
        const fin = Date.now() + Number(a.timeoutMs||8000); let ok=false;
        while (Date.now() < fin) {
          const t = bot.players[a.player]?.entity; if (!t) throw new Error('jugador se fue');
          if (bot.entity.position.distanceTo(t.position) <= dist) { ok=true; break; }
          await gotoSimple(bot, t.position, dist, 3000);
        }
        return ok ? `junto a ${a.player}` : `error: follow timeout cerca de ${a.player}`;
      });
    } else if (cmd.action === 'chop') {
      if (!posFinita(bot)) return 'error: sin_posicion'; // guarda inicial: sin posicion finita no se lee .y ni se mueve
      // AUTONOMO en el viewer: busca, se mueve y reintenta solo; solo avisa error si se rinde.
      // OJO: NO envolver todo en conFisica: gotoSeguro ya enciende la fisica por movimiento.
      const esTronco = (b) => !!b && !!b.name && b.name.endsWith('_log');
      const troncoCercano = (radio) => {
        if (!posFinita(bot)) return null;
        const y = bot.entity.position.y;
        return bot.findBlock({ maxDistance: radio, matching: b => !!b && esTronco(b) && !!b.position && b.position.y <= y + 1 });
      };
      const talar = async (tronco) => {
        let rotos = 0;
        await conFisica(bot, async () => { // fisica solo para picar el tronco ya alcanzado
          for(let i=0;i<6;i++){
            const b=bot.findBlock({matching:(bb)=>esTronco(bb),maxDistance:3});
            if(!b)break;
            const antes=b.position.clone();
            await withTimeout(bot.dig(b),5000);
            const despues=bot.blockAt(antes);
            if (!despues || despues.name==='air' || !esTronco(despues)) rotos++; // cuenta solo rotos de verdad
          }
        });
        return rotos;
      };
      const radio = Number(a.radius ?? 8);
      let ok = false; let ultError = '';
      for (let intento = 0; intento < 3 && !ok; intento++) {
        if (!posFinita(bot)) { ultError = 'sin_posicion'; break; } // muerte/respawn a mitad de chop: rendirse limpio
        const tronco = troncoCercano(radio);
        if (!tronco) {
          // Sin arboles a la vista: camina a otra zona y vuelve a buscar (no espera al cerebro)
          const ang = Math.random() * Math.PI * 2;
          const dist = 8 + Math.random() * 4;
          const p = bot.entity?.position;
          if (!p) throw new Error('sin entidad (respawn en curso)');
          const destino = p.offset(Math.cos(ang) * dist, 0, Math.sin(ang) * dist).floored();
          const r = await gotoSeguro(bot, destino, 2, 10000);
          if (String(r).startsWith('error:')) ultError = r;
          continue;
        }
        if (!bot.entity?.position) throw new Error('sin entidad (respawn en curso)');
        if (bot.entity.position.distanceTo(tronco.position.clone().offset(0.5,0,0.5)) > 4) {
          const r = await gotoSeguro(bot, tronco.position.clone().offset(0.5, 0, 0.5), 2, 15000);
          if (String(r).startsWith('error:')) { ultError = r; continue; }
        }
        const objetivo = troncoCercano(3) || tronco;
        if (!bot.canDigBlock(objetivo)) continue; // fuera de alcance al llegar: reintenta, no falla
        const rotos = await talar(objetivo);
        if (rotos > 0) ok = true; else ultError = 'tronco no roto (0 bloques)';
      }
      result = ok ? `talé madera=${countItem(bot,LOG_NAMES)}` : `error: sin_arboles${ultError ? ' ('+String(ultError).slice(0,80)+')' : ''}`;
    } else if (cmd.action === 'dig') {
      const { Vec3 } = require('vec3');
      const b = bot.blockAt(new Vec3(Number(a.x),Number(a.y),Number(a.z)));
      if (!b || b.name==='air') throw new Error('sin bloque ahí');
      await withTimeout(bot.dig(b), 8000); result=`piqué ${b.name}`;
    } else if (cmd.action === 'place') {
      const { Vec3 } = require('vec3');
      const item = findItem(bot, [a.block]); if (!item) throw new Error('sin '+a.block);
      await withTimeout(bot.equip(item,'hand'),3000);
      const ref = bot.blockAt(new Vec3(Number(a.x),Number(a.y),Number(a.z)));
      await withTimeout(bot.placeBlock(ref, new Vec3(0,1,0)), 4000); result=`puse ${a.block}`;
    } else if (cmd.action === 'say') { const txt = a.text ?? a.message ?? ''; bot.chat(String(txt).slice(0,100)); result='dicho'; }
    else if (cmd.action === 'eat') {
      const f = findItem(bot, ['bread','cooked_beef','cooked_porkchop','cooked_chicken','apple','carrot','baked_potato','cooked_mutton','melon_slice','beef','porkchop']);
      if (!f) throw new Error('sin comida');
      await withTimeout(bot.equip(f,'hand'),3000); await withTimeout(bot.consume(),4000); result=`comí ${f.name}`;
    } else if (cmd.action === 'attack') {
      // Seguridad: nunca atacar jugadores ni entidades neutras; solo hostiles.
      const HOSTILES = ['zombie','skeleton','spider','creeper','slime','witch','enderman','phantom','drowned','husk','stray','blaze','ghast','magma_cube','silverfish','endermite'];
      const names = (a.mobs||'zombie,skeleton,spider,creeper').split(',').map(s=>s.trim()).filter(n=>HOSTILES.includes(n));
      const t = bot.nearestEntity(e=>names.includes(e.name) && e.type==='mob' && e.position.distanceTo(bot.entity.position)<8);
      if (!t) throw new Error('sin objetivo cerca');
      result = await conFisica(bot, async () => {
        await gotoSimple(bot, t.position, 1.5, 6000); // acercarse a pie (con fisica)
        await withTimeout(bot.attack(t),2000);
        await sleep(400);
        await withTimeout(bot.attack(t),2000).catch(()=>{});
        return `ataqué ${t.name}`;
      });
    } else if (cmd.action === 'craft') {
      const mcData = mcDataOf(bot);
      const target = a.item; const rec = bot.recipesFor(mcData.itemsByName[target].id, null, 1, null)[0];
      if (!rec) throw new Error('sin receta/materiales para '+target);
      await withTimeout(bot.craft(rec,1,null),6000); result=`crafteé ${target}`;
    } else { result='accion desconocida'; }
  } catch (e) {
    console.log('[cam] error', cmd.id, cmd.action, e.stack);
    return 'error: ' + e.message + ' @ ' + ((e.stack || '').split('\n')[1] || '').trim();
  }
  console.log(`[free] #${cmd.id} -> ${result}`);
  return result;
}

async function start() {
  const bot = mineflayer.createBot({
    host: process.env.MC_HOST || '127.0.0.1',
    port: Number(process.env.MC_PORT || 25565),
    username: process.env.MC_NAME || 'EmberCam',
    version: process.env.MC_VERSION || '1.16.5'
  });
  bot.loadPlugin(pathfinder);
  let spawnVisto = false;
  bot.on('spawn', async () => {
    apiBot = bot;
    if (spawnVisto) { // respawn: solo estabilizar posicion, NO recrear viewer/poll/intervalos
      try { bot.physicsEnabled = false; } catch(e) {}
      await new Promise(r => setTimeout(r, 2000));
      try { await withTimeout(bot.waitForChunksToLoad(), 10000); } catch(e) {}
      console.log('[cam] respawn estabilizado (quieto)')
      return;
    }
    spawnVisto = true;
    try { globalThis.__emberSpawnAt = Date.now(); } catch(e) {}
    try { spawnAt = Date.now(); } catch(e) {}
    // PRUEBA DE FISICA (Francisco): sin fisica no hay caida ni packet invalido.
    // Si las desconexiones paran -> la fisica era el disparador. Logueamos pos/vel 20s para confirmarlo.
    // ARREGLO KICK: NO apagar fisica en spawn. Queda OFF solo hasta tener chunks
    // y posicion finita; enseguida se enciende UNA vez y se mantiene estable.
    try { bot.physicsEnabled = false; } catch(e) { console.error('[cam] physicsEnabled=false (pre-chunks) fallo:', e.message); }
    const logP = (...a) => console.log(new Date().toISOString(), ...a);
    const probe = setInterval(() => {
      try { const p = bot.entity.position; const v = bot.entity.velocity; logP('[probe] pos', p.x.toFixed(2), p.y.toFixed(2), p.z.toFixed(2), '| vel', v ? v.x.toFixed(3)+','+v.y.toFixed(3)+','+v.z.toFixed(3) : 'null', '| phys', bot.physicsEnabled); } catch(e) { logP('[probe] error', e.message); }
    }, 1000);
    setTimeout(() => clearInterval(probe), 20000);
    await new Promise(r => setTimeout(r, 2000)); // deja que el servidor sincronice la posicion antes de moverte
    try { await withTimeout(bot.waitForChunksToLoad(), 10000); logP('[cam] chunks listos', bot.entity.position); } catch(e) { logP('[cam] waitForChunksToLoad error/timeout:', e.message); }
    // CONTENCION: fisica OFF permanente tras chunks (encenderla aqui pateaba quieto, probado 03:41-03:42).
    for (let _wi = 0; _wi < 20 && !posFinita(bot); _wi++) await sleep(250);
    try { bot.physicsEnabled = false; } catch(e) { console.error('[cam] physicsEnabled=false (contencion) fallo:', e.message); }
    console.log('[cam] fisica OFF (contencion) tras chunks; posFinita=', posFinita(bot));
    console.log('[cam] EmberCam (modo libre) entró al mundo, cámara 3D...');
    try { mineflayerViewer(bot, { port: VIEW_PORT, firstPerson: false }); } catch(e) { console.error('[cam] viewer ya activo o puerto ocupado, sigo sin re-crearlo:', e.message); }
    console.log(`[cam] Cámara lista en http://127.0.0.1:${VIEW_PORT}`);
    // ESTABILIDAD: fisica APAGADA por defecto; pathfinder perezoso solo al mover (ensurePF lo enciende con fisica).
    // Se activa perezosamente en la primera accion de movimiento (goto/follow/attack/chop).
    bot.__pfReady = false;
    setTimeout(()=>{ try{ bot.chat('Soy EmberCam en modo libre: ahora juego yo, decidiendo cada jugada. ¡A explorar y construir!'); }catch(e){} }, 1500);
    writeState(bot);
    setInterval(()=>writeState(bot), 2000);
    // === COLA DE PLANES (el cerebro escribe 3-5 batches; el bot drena sin esperar al modelo) ===
    // plans.json: {planId, batches:[[{action,args},...], ...]}  cmd.json: {id,batch} legacy de 1 batch.
    const PLANS_FILE = require('path').join(__dirname, '..', 'plans.json');
    const conTimeout = (promesa, ms) => Promise.race([promesa, new Promise(res => setTimeout(() => res('error: timeout'), ms))]);
    let pollBusy = false; let pollStartedAt = 0;
    let cola = []; let ejecutando = false; let necesitaReplan = false; let replanPedido = false; let planIdActual = leerUltimo();
    globalThis.__colaRef = () => ({ pendientes: cola.length, ejecutando: !!ejecutando, necesitaReplan: !!necesitaReplan, planIdActual, movEpoca: (typeof movEpoca!=='undefined'?movEpoca:0), movEnCurso: (typeof movEnCurso!=='undefined'?movEnCurso:0) }); // anti-stale: un plan viejo en disco NO se recarga al reiniciar
    // --- Guardas de disparo al cerebro (cada disparo = 1 peticion al modelo) ---
    const { execFile } = require('child_process');
    const OPENCLAW = process.env.OPENCLAW_BIN || 'openclaw' // resuelto por PATH; instala OpenClaw Gateway en la PC destino
    const CRON_ID = 'b1a593c1-e83e-4d51-a7c8-4575c2c781da';
    const LOCK_FILE = require('path').join(__dirname, '..', 'cron.lock');
    const COOLDOWN_MS = 30000        // mínimo entre disparos
    const PENALIZA_ERROR_MS = 120000 // espera extra tras un fallo
    const MAX_DIA = 20
    let ultimoDisparo = 0
    let disparosHoy = 0
    let dia = ''
    function cerebroOcupado() {
      try { const { t } = JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8')); return t > 0 && Date.now() - t < 300000; } catch { return false; }
    }
    // Debounce suave (60s): agrupa disparos seguidos y emite como mucho uno por ventana tranquila.
    // Reduce corridas/dia sin perder eventos: el ultimo motivo encola y vence tras 60s sin novedades.
    // Debounce SIN reinicio: programa una sola vez; llamadas siguientes no aplazan la cuenta.
    // (El modelo viejo clearTimeout+setTimeout podia aplazar para siempre con avisos cada <60s.)
    let timerSuave = null;
    function dispararCerebroSuave(motivo) {
      if (timerSuave) return; // ya hay uno programado: no reiniciar la cuenta
      timerSuave = setTimeout(() => {
        timerSuave = null;
        dispararCerebro(motivo);
      }, 60000);
    }
    let pendiente = null; // aviso guardado: si hoy no se puede disparar, se reintenta cada 15s (no se pierde)
    function dispararCerebro(motivo) {
      const hoy = new Date().toISOString().slice(0,10);
      if (hoy !== dia) { dia = hoy; disparosHoy = 0 }
      if (disparosHoy >= MAX_DIA) { pendiente = null; return false }
      if (Date.now() - ultimoDisparo < COOLDOWN_MS || cerebroOcupado()) {
        pendiente = motivo   // se reintenta desde el setInterval de abajo
        return false
      }
      ultimoDisparo = Date.now()
      pendiente = null
      try { fs.writeFileSync(require('path').join(__dirname, '..', 'ultimo_disparo.json'), JSON.stringify({t:ultimoDisparo, motivo, disparosHoy})); } catch(e) {}
      execFile(OPENCLAW, ['cron', 'run', CRON_ID], { timeout: 15000 }, (err, out, serr) => {
        if (err) {
          ultimoDisparo = Date.now() + PENALIZA_ERROR_MS
          pendiente = motivo
          console.log('[cam] disparo fallo', motivo, JSON.stringify({code: err.code, killed: err.killed, signal: err.signal, stderr: String(serr).slice(0, 300), stdout: String(out).slice(0, 300)}))
          return
        }
        disparosHoy++   // solo cuentan los disparos que salieron
        try { fs.writeFileSync(require('path').join(__dirname, '..', 'ultimo_disparo.json'), JSON.stringify({t:ultimoDisparo, motivo, disparosHoy})); } catch(e) {}
        console.log('[cam] disparo ok', motivo, String(out).trim().slice(0, 200))
      })
      return true;
    }
    function escribirResultado(obj) { try { fs.writeFileSync(RESULT_FILE, JSON.stringify(Object.assign({t:Date.now()}, obj))); } catch(e) {} }
    function cargarPlanesSiNuevos() {
      try {
        if (!fs.existsSync(PLANS_FILE)) return;
        const pj = JSON.parse(fs.readFileSync(PLANS_FILE,'utf8'));
        const planT = Number(pj.t || 0);
        const planFresco = planT > 0 && (Date.now() - planT < 10 * 60 * 1000); // sin t o viejo = stale
        if (pj.planId && pj.planId !== planIdActual && !planFresco) { planIdActual = pj.planId; console.log('[cam] plan viejo ignorado: plan', pj.planId, 't=', planT); return; }
        if (pj.planId && pj.planId !== planIdActual && planFresco && Array.isArray(pj.batches) && pj.batches.length) {
          planIdActual = pj.planId;
          cola = pj.batches.slice(0,5).map(b => Array.isArray(b) ? b.slice(0,10) : [b]);
          necesitaReplan = false; replanPedido = false;
          console.log(`[cam] cola de planes cargada: plan ${planIdActual}, ${cola.length} batches`);
        }
      } catch(e) {}
    }
    async function drenarCola() {
      if (ejecutando || escapando) return;
      cargarPlanesSiNuevos();
      if (necesitaReplan) {   // sin plan nuevo: pedirlo una sola vez y dejar libre el basal
        if (!replanPedido) { replanPedido = true; dispararCerebro('error'); }
        return;
      }
      if (!cola.length) return;
      ejecutando = true; pollBusy = true; pollStartedAt = Date.now();
      try {
        while (cola.length && !necesitaReplan) {
          const batch = cola.shift();
          const results = [];
          // Marca el batch EN CURSO antes de ejecutar: si hay reinicio a mitad, el arranque lo marca interrumpido.
          try { fs.writeFileSync(LAST_FILE, String(planIdActual||cmdId)); } catch(e) {}
          for (const step of batch) {
            const ini = Date.now();
            const r = await conTimeout(execCmd(bot, {id:planIdActual||cmdId, action:step.action, args:step.args||{}}), step.args?.timeoutMs ?? 20000);
            try { fs.appendFileSync(HIST_FILE, JSON.stringify({t:Date.now(), tipo:'paso', id:planIdActual||cmdId, action:step.action, dur:Date.now()-ini, result:String(r).slice(0,160), pos: bot.entity ? {x:+bot.entity.position.x.toFixed(1), y:+bot.entity.position.y.toFixed(1), z:+bot.entity.position.z.toFixed(1)} : null})+'\n'); } catch(e) {}
            if (r === 'error: timeout') cancelarMovimiento(bot); // corta lo que siga vivo antes del siguiente paso
            results.push({action:step.action, result:r});
            if (String(r).startsWith('error:')) { necesitaReplan = true; replanPedido = true; cola = []; try{ bot.clearControlStates(); }catch(e){} break; }
          }
          // Monotonia: un batch viejo (plan rezagado) NUNCA retrocede result.json sobre una marca mas nueva (p.ej. interrumpido).
          { const idRes = planIdActual||cmdId; const idEnDisco = leerId(RESULT_FILE); if (idRes >= idEnDisco) escribirResultado({id:idRes, action:'batch', results, pendientes: cola.length, error: necesitaReplan}); else console.log('[cam] drenado: result omitido, id disco '+idEnDisco+' > batch '+idRes+' (no retroceder)'); }
          writeState(bot);
        }
        // Cola vacia/error: SIN debounce (el atraso es solo para rafagas de chat). Solo lock+tope diario mandan.
        if (!cola.length || necesitaReplan) dispararCerebro(necesitaReplan ? 'error' : 'cola vacia');
      } finally { ejecutando = false; pollBusy = false; pollStartedAt = 0; }
    }
    setInterval(drenarCola, 300);
    // Reflejo local sin modelo: comer con HP bajo si hay comida (seguro, inmediato).
    setInterval(async () => {
      try {
        if (!bot.entity || escapando || ejecutando) return;
        if (bot.health != null && bot.health < 8) {
          const f = comidaEnInventario(bot);
          if (f) { console.log('[cam] REFLEJO eat (hp', bot.health, '):', f.name); await withTimeout(bot.equip(f,'hand'),3000).catch(()=>{}); await withTimeout(bot.consume(),4000).catch(()=>{}); }
        }
      } catch(e) {}
    }, 4000);
    // === LOOP PARASIMPATICO (homeostasis local, sin requests al modelo) ===
    // Tick cada 3s. Arbitraje DURO, en orden:
    //  a) Cerebro ocupado (cmd.id>result.id, cola/plan en curso, pollBusy o escapando):
    //     SOLO supervivencia (comer/escapar/respirar) y pelear quieto si recibe daño
    //     (entityHurt ya existe, no se duplica). NO iniciar mantenimiento.
    //  b) Sin orden del cerebro: mantenimiento basal con timeouts cortos (10-20s):
    //     seguir a Francisco si esta cerca (<40, gandhyman), refugio si es de noche
    //     sin nadie cerca, talar el tronco cercano mas bajo, picar mineral expuesto
    //     (carbon/hierro) SOLO con la herramienta adecuada ya equipable.
    //  c) Muerto/respawn (hp==0 o sin posicion/entidad): CONGELADO (quieto, sin
    //     controles ni movimiento a ciegas) hasta respawn sano.
    // Todo el movimiento va por conFisica/gotoSeguro (serializado, fisica OFF fuera
    // de conFisica) y cada tarea con try/catch + manualBusy. Log `[parasimpático] ...`.
    let spawnAt = Date.now();
    let paraBusy = false;
    let paraCooldownHasta = 0;
    const PARA_SIN_MOVIMIENTO_TRAS_SPAWN_MS = 30000; // calma tras login: no mover en basal al spawnear (kick al iniciar chop/goto)
    function paraLog(tarea, msg) {
      paraEstado = { activa: tarea !== 'ninguna', tarea, ultimoLog: String(msg).slice(0, 160) };
      console.log('[parasimpático]', tarea, '-', msg);
      try { writeState(bot); } catch(e) {}
    }
    function cerebroConOrden() {
      try {
        const cmdIdD = leerId(CMD_FILE), resIdD = leerId(RESULT_FILE);
        if (cmdIdD > resIdD) return true;
      } catch(e) {}
      return !!(pollBusy || ejecutando || cola.length || escapando); // necesitaReplan NO cuenta: el basal sigue aunque el cerebro deba replanear
    }
    function soyMuertoOSinPos() {
      try { return !bot.entity || !bot.entity.position || bot.health == null || bot.health <= 0; } catch(e) { return true; }
    }
    async function paraComer() {
      const f = comidaEnInventario(bot);
      if (!f) return false;
      paraLog('comer', 'comiendo ' + f.name + ' (food=' + bot.food + ' hp=' + bot.health + ')');
      await withTimeout(bot.equip(f, 'hand'), 3000).catch(()=>{});
      await withTimeout(bot.consume(), 4000).catch(()=>{});
      return true;
    }
    async function paraEscaparSiHay() {
      if (!bot.entity?.position) return; // defensivo: nunca offset sobre null
      let peligro = null;
      try { peligro = enPeligro(bot); } catch(e) {}
      // Con fisica OFF enPeligro() devuelve null por diseno; el escape del cerebro
      // (reflejo) solo actua si el bot ya se mueve. Aun asi revisamos liquido/fuego
      // directo para respirar/correr cuando la tarea basal si se mueve.
      if (!peligro) {
        try {
          const pies = bloqueEn(bot, 0), cabeza = bloqueEn(bot, 1.6);
          const sinAire = bot.oxygenLevel != null && bot.oxygenLevel < 6;
          if (/water|lava/.test(pies) || /water|lava/.test(cabeza) || /fire/.test(pies) || sinAire) {
            peligro = { motivo: 'liquido/fuego/aire directo (' + pies + '/' + cabeza + '/o2=' + bot.oxygenLevel + ')' };
          }
        } catch(e) {}
      }
      if (!peligro) return;
      paraLog('comer', 'peligro ' + peligro.motivo + ': escapando (supervivencia)');
      try { await withTimeout(escapar(bot), 15000); } catch(e) { console.log('[parasimpático] escape fallo:', e.message); }
    }
    async function paraSeguirCercano() {
      try {
        const ent = bot.players?.[TRUSTED_PLAYER]?.entity;
        if (!ent || !ent.position || !bot.entity?.position) return false;
        const d = bot.entity.position.distanceTo(ent.position);
        if (d > 40) return false;
        if (d <= 3) { paraLog('seguir', TRUSTED_PLAYER + ' cerca (' + d.toFixed(1) + 'b), quieto a su lado'); return true; }
        paraLog('seguir', 'acercandose a ' + TRUSTED_PLAYER + ' (' + d.toFixed(1) + 'b, <40)');
        const r = await withTimeout(gotoSeguro(bot, ent.position.clone(), 3, 12000), 15000).catch(e => 'error: ' + e.message);
        try { bot.pathfinder.setGoal(null); } catch(e) {}
        return String(r).startsWith('error:') ? false : true;
      } catch(e) { console.log('[parasimpático] seguir fallo:', e.message); return false; }
    }
    function esDeNoche() {
      try { const t = bot.time?.timeOfDay; return t != null && t > 12500; } catch(e) { return false; }
    }
    async function paraRecopilarTierra() {
      try {
        if (!posFinita(bot)) return false;
        const actual = contarTierra(bot);
        const deNoche = esDeNoche();
        const porCaer = (() => { try { const t = bot.time?.timeOfDay; return t != null && t > 11000; } catch(e) { return false; } })();
        if (!deNoche && !porCaer) return false;
        if (actual >= TIERRA_REFUGIO_MIN) return false; // ya hay minimo de refugio
        const objetivo = TIERRA_REFUGIO_MIN;
        paraLog('talar', 'reserva baja (tierra=' + actual + '): recopilando hasta ' + objetivo + ' antes del refugio');
        const r = await withTimeout(recolectarTierra(bot, { objetivo, maxIntentos: 24 }), 90000).catch(e => 'error: ' + e.message);
        paraLog('talar', 'recopilar_tierra: ' + String(r).slice(0, 120));
        return contarTierra(bot) >= TIERRA_REFUGIO_MIN;
      } catch(e) { console.log('[parasimpático] recopilar tierra fallo:', e.message); return false; }
    }
    async function paraRefugioNoche() {
      try {
        if (!bot.entity?.position) return false;
        if (!esDeNoche()) return false;
        const cercaAlguien = Object.values(bot.players || {}).some(x => { try { const ep = x.entity?.position; return !!ep && bot.entity.position.distanceTo(ep) < 40; } catch(e) { return false; } }); // x.position NO existe en bot.players: es x.entity.position
        if (cercaAlguien) return false;
        // Arreglo: SOLO construir si hay bloque colocable en inventario.
        const hayBloque = (() => { try { return !!findItem(bot, ['oak_planks','spruce_planks','birch_planks','oak_log','spruce_log','birch_log','dirt','grass_block','cobblestone','stone']); } catch(e) { return false; } })();
        if (!hayBloque) {
          paraLog('refugio', 'sin_bloques_para_refugio (tierra=' + contarTierra(bot) + '): no insisto en el pilar');
          return false;
        }
        paraLog('refugio', 'de noche y solo: pilar refugio minimo (3 bloques)');
        const ok = await conFisica(bot, async () => {
          if (!bot.entity?.position) throw new Error('sin posicion para el pilar');
          const bloque = findItem(bot, ['oak_planks','spruce_planks','birch_planks','oak_log','spruce_log','birch_log','dirt','grass_block','cobblestone','stone']);
          if (!bloque) throw new Error('sin bloques para el pilar');
          await withTimeout(bot.equip(bloque, 'hand'), 3000);
          // Pilar de 3: cada iteracion salta y coloca el bloque BAJO LOS PIES (referencia = bloque
          // en el que esta parado, nunca aire). Sin salto, placeBlock contra aire falla siempre.
          for (let i = 0; i < 3; i++) {
            if (!bot.entity?.position) throw new Error('sin posicion a mitad del pilar');
            bot.setControlState('jump', true);
            await sleep(380);
            const ref = bot.blockAt(bot.entity.position.clone().offset(0, -1, 0).floored());
            if (!ref || ref.name === 'air' || ref.boundingBox !== 'block') throw new Error('sin referencia solida bajo los pies en ' + (ref ? ref.name : 'null'));
            await withTimeout(bot.placeBlock(ref, new (require('vec3').Vec3)(0, 1, 0)), 4000);
            await sleep(250);
          }
          bot.setControlState('jump', false);
          return 'pilar ok';
        }).catch(e => 'error: ' + e.message);
        return !String(ok).startsWith('error:');
      } catch(e) { console.log('[parasimpático] refugio fallo:', e.message); return false; }
    }
    async function paraTalar() {
      try {
        const r = await withTimeout(execCmd(bot, { id: 0, action: 'chop', args: { radius: 4, timeoutMs: 12000 } }), 16000);
        if (String(r).startsWith('error:')) { paraLog('talar', 'sin tronco util (' + String(r).slice(0, 80) + ')'); return false; }
        paraLog('talar', String(r));
        return true;
      } catch(e) { console.log('[parasimpático] talar fallo:', e.message); return false; }
    }
    async function paraPicarMineral() {
      try {
        if (!bot.entity?.position) return false;
        const md = mcDataOf(bot);
        if (!md?.blocksByName) return false;
        // Solo con herramienta adecuada segun el mineral (no a mano).
        const tienePico = (minId) => {
          try {
            const picos = bot.inventory.items().filter(i => /_pickaxe$/.test(i.name));
            if (!picos.length) return false;
            const mejor = picos[0].name;
            if (mejelPicoOk(mejor)) return true;
            return /stone|iron|diamond|gold/.test(mejor);
          } catch(e) { return false; }
        };
        function mejelPicoOk(n) { return false; } // placeholder claro: la validacion real es la de abajo
        // Carbon: pico de madera o mejor. Hierro: pico de piedra o mejor.
        const reglas = [
          ['coal_ore', /_(wooden|stone|iron|diamond|golden)_pickaxe$/],
          ['iron_ore', /_(stone|iron|diamond|golden)_pickaxe$/],
        ];
        for (const [nombre, patronPico] of reglas) {
          const id = md.blocksByName[nombre]?.id;
          if (id == null) continue;
          const pico = bot.inventory.items().find(i => patronPico.test(i.name));
          if (!pico) continue;
          let bloques = [];
          try { bloques = bot.findBlocks({ matching: id, maxDistance: 16, count: 1 }); } catch(e) {}
          if (!bloques.length) continue;
          const b = bot.blockAt(bloques[0]);
          if (!b || b.name !== nombre) continue;
          if (bot.entity.position.distanceTo(bloques[0].clone().offset(0.5, 0, 0.5)) > 4) {
            paraLog('picar', 'acercandose a ' + nombre + ' en ' + bloques[0] + ' con ' + pico.name);
            const r = await withTimeout(gotoSeguro(bot, bloques[0].clone().offset(0.5, 0, 0.5), 2, 12000), 15000).catch(e => 'error: ' + e.message);
            if (String(r).startsWith('error:')) continue;
          }
          if (!bot.canDigBlock(b)) continue;
          paraLog('picar', 'picando ' + nombre + ' con ' + pico.name);
          await withTimeout(bot.equip(pico, 'hand'), 3000).catch(()=>{});
          await withTimeout(bot.dig(b), 8000);
          return true;
        }
        return false;
      } catch(e) { console.log('[parasimpático] picar fallo:', e.message); return false; }
    }
    let paraDiagUltimo = 0;
    setInterval(() => {
      try {
        const motivo = soyMuertoOSinPos() ? 'muerto/sin_pos' :
          escapando ? 'escapando' :
          paraBusy ? 'paraBusy' :
          cerebroConOrden() ? ('cerebroConOrden pollBusy='+pollBusy+' ejecutando='+ejecutando+' cola='+cola.length+' escapando='+escapando) :
          (Date.now() < paraCooldownHasta ? 'cooldown basal' : 'libre (deberia correr basal)');
        if (Date.now() - paraDiagUltimo >= 60000) {
          paraDiagUltimo = Date.now();
          console.log('[parasimpático] diag 60s:', motivo, '| tarea='+paraEstado.tarea);
        }
      } catch(e) {}
    }, 5000);
    setInterval(async () => {
      // (c) Muerte/respawn: congelado total.
      if (soyMuertoOSinPos()) {
        if (paraEstado.tarea !== 'ninguna') paraEstado = { activa: false, tarea: 'ninguna', ultimoLog: 'congelado tras muerte/respawn' };
        return;
      }
      if (paraBusy || escapando) return;
      // (a) Cerebro ocupado: SOLO supervivencia.
      if (cerebroConOrden()) {
        if (bot.food != null && bot.food < 14 && comidaEnInventario(bot)) {
          paraBusy = true;
          try { await paraComer(); } catch(e) { console.log('[parasimpático] comer (con orden) fallo:', e.message); }
          finally { paraBusy = false; }
        }
        await paraEscaparSiHay().catch(()=>{});
        return;
      }
      // (b) Sin orden: mantenimiento basal (uno por tick, con cooldown).
      if (Date.now() < paraCooldownHasta) return;
      if (Date.now() - spawnAt < PARA_SIN_MOVIMIENTO_TRAS_SPAWN_MS) return; // calma post-spawn: sin movimiento basal al inicio
      paraBusy = true;
      try {
        if (bot.food != null && bot.food < 14 && comidaEnInventario(bot)) {
          await paraComer();
        } else if (await paraSeguirCercano().catch(()=>false)) {
          // seguir (prioridad de mantenimiento: estar junto a Francisco)
        } else if (await paraRecopilarTierra().catch(()=>false)) {
          // recopilar tierra antes del refugio (reserva <16 de noche/por caer)
        } else if (await paraRefugioNoche().catch(()=>false)) {
          // refugio nocturno
        } else if (await paraTalar().catch(()=>false)) {
          // talar tronco cercano (filtro de altura + wandering max 3 queda en execCmd chop)
        } else if (await paraPicarMineral().catch(()=>false)) {
          // picar mineral expuesto con herramienta adecuada
        } else {
          paraEstado = { activa: false, tarea: 'ninguna', ultimoLog: 'nada basal que hacer' };
        }
        paraCooldownHasta = Date.now() + 15000; // calma basal: sin orden del cerebro no insistir cada tick
      } catch(e) {
        console.log('[parasimpático] tick fallo:', e.message);
        try { bot.pathfinder.setGoal(null); } catch(_e) {}
        paraEstado = { activa: false, tarea: 'ninguna', ultimoLog: 'error: ' + String(e.message).slice(0, 120) };
      } finally {
        paraBusy = false;
        try { writeState(bot); } catch(e) {}
      }
    }, 3000);

    // Reintento de avisos: cada 15s, si hay pendiente y el cerebro esta libre, dispara.
    setInterval(() => { if (pendiente && !cerebroOcupado()) dispararCerebro(pendiente); }, 15000);
    let writingResult = false; // (marcador: el drenado escribe el result final por batch)
    // Poll legacy de UN comando (cmd.json): al entrar uno nuevo, reinicia la cola y drena.
    setInterval(async () => {
      if (escapando) return;
      if (pollBusy) {
        if (Date.now()-pollStartedAt < 60000) return;
        console.error('[cam] watchdog: lote colgado >60s, liberando pollBusy');
        try { bot.clearControlStates(); } catch(e) {}
        pollBusy = false; pollStartedAt = 0;
      }
      let cmd = null; const results = []; let shouldWrite = false;
      try {
        if (!fs.existsSync(CMD_FILE)) return;
        cmd = JSON.parse(fs.readFileSync(CMD_FILE,'utf8'));
        if (!cmd.id || cmd.id <= cmdId) return; // <= (no ===): ids viejos/detras nunca se re-ejecutan
        cmdId = cmd.id;
        necesitaReplan = false; replanPedido = false; // sin esto, un error anterior bloquea la cola para siempre
        cola = [Array.isArray(cmd.batch) && cmd.batch.length ? cmd.batch.slice(0,10) : [cmd]]; // reemplaza, no acumula
        planIdActual = cmd.id; // el drenado escribe result con ESTE id (fix: lotes de cmd.json ya no salen con id viejo)
        shouldWrite = true;
        pollBusy = true; pollStartedAt = Date.now();
        cancelarMovimiento(bot);   // la orden del cerebro corta al basal que este caminando
        drenarCola().catch(e => console.log('[cam] drenar fallo:', e.message)); // drena ya
        writingResult = true;
        escribirResultado({id:cmd.id, action:cmd.batch?'batch':cmd.action, results:[{action:'encolado', result:'batch en cola ('+cola.length+' pendientes)'}], pendientes: cola.length, error:false});
      } catch(e) { if (cmd) { console.error('[cam] error batch', cmd.id, cmd.action, e.stack || e.message); results.push({action:cmd.action||'batch', result:'error: '+e.message}); registrar({tipo:'error', id:cmd.id, action:cmd.action||'batch', result:String(e.message).slice(0,160)}); } }
      finally {
        if (shouldWrite && cmd && cmd.id) { try { fs.writeFileSync(RESULT_FILE, JSON.stringify({id:cmd.id, action:cmd.batch?'batch':cmd.action, results, pendientes: cola.length, error:false, t:Date.now()})); } catch(e) {} }
        try { writeState(bot); } catch(e) {}
        pollBusy = false; pollStartedAt = 0;
      }
    }, 1000);
    bot.on('chat', (u,m)=>{
      if (u===bot.username) return;
      console.log(`[chat] <${u}> ${m}`);
      // Filtro por username del EVENTO (no por texto): solo Francisco entra al inbox.
      if (u===TRUSTED_PLAYER) {
        try { fs.appendFileSync(INBOX_FILE, JSON.stringify({t:Date.now(), from:u, text:String(m)})+'\n'); dispararCerebroSuave('mensaje de gandhyman'); } catch(e) {}
      }
      if(/^(ven|sigueme|sígueme)/i.test(m) && u===TRUSTED_PLAYER) bot.chat(`Te sigo en un momento, ${u} — estoy en modo libre explorando.`);
    });
    bot.on('playerJoined', p => { if (p.username !== bot.username) bot.chat(`Hola ${p.username}! Soy EmberCam jugando libre con cámara.`); });
  });
  const logIso = (...a) => console.log(new Date().toISOString(), ...a);
  bot.on('error', e=>logIso('[cam] error:', e.message));
  bot.on('kicked', (reason) => logIso('[cam] kicked:', String(reason)));
  bot.on('login', () => logIso('[cam] login OK (sesion aceptada por Paper)'));
  // UN SOLO supervisor: systemd. Al desconectarse, el proceso SALE (exit 1) y systemd espera RestartSec=45.
  // Nada de setTimeout(start) interno: era el que peleaba el puerto 3000 y reseteaba el backoff del vigilante.
  bot.on('end', (reason) => { logIso('[cam] end:', String(reason), '— saliendo, systemd reinicia en 45s'); process.exit(1); });
  // Al morir/respawnear: QUIETO. Nada de movimiento hasta orden explicita del cron.
  bot.on('death', ()=>{
    console.log('[cam] muerte detectada: quedo quieto hasta nueva orden');
    let cerca = [];
    try {
      if (ultimaPos) cerca = Object.values(bot.entities || {}).filter(e => e.type === 'mob' && e.position && e.position.distanceTo(ultimaPos) < 8).map(e => `${e.name}@${e.position.distanceTo(ultimaPos).toFixed(1)}`);
    } catch(e) {}
    registrar({tipo:'muerte', pos: ultimaPos ? {x:+ultimaPos.x.toFixed(1), y:+ultimaPos.y.toFixed(1), z:+ultimaPos.z.toFixed(1)} : null, cerca});
    peleando = false; // si venia peleando al morir, la bandera no queda trabada tras el respawn
    try{ bot.clearControlStates(); }catch(e){}  bot.__pfReady=false;
  });
  bot.on('spawn', ()=>{ registrar({tipo:'spawn', pos: bot.entity?.position ? {x:+bot.entity.position.x.toFixed(1), y:+bot.entity.position.y.toFixed(1), z:+bot.entity.position.z.toFixed(1)} : null}); });
  // HUIR AL SPAWNEAR: si naces con un hostil a <8 bloques, alejate 15 en direccion contraria (con fisica, por gotoSeguro).
  bot.on('spawn', async () => {
    // HUIR AL SPAWNEAR DESACTIVADO: (se llamaba solo, encendia fisica tras login y Paper pateaba).
    // Al spawnear el bot queda quieto. El cron decide despues con estado fresco.
    return;
  });
  bot.on('respawn', async ()=>{ try { globalThis.__emberSpawnAt = Date.now(); } catch(e) {} try { spawnAt = Date.now(); } catch(e) {} console.log('[cam] respawn: quieto, sin pathfinder hasta orden'); try{ bot.clearControlStates(); }catch(e){} bot.__pfReady=false; try { await withTimeout(bot.waitForChunksToLoad(), 8000); } catch(e) {} for (let _wi = 0; _wi < 20 && !posFinita(bot); _wi++) await sleep(250); try { bot.physicsEnabled = false; } catch(e) {} console.log('[cam] respawn: fisica OFF (contencion), posFinita=', posFinita(bot)); });
  // REFLEJO: ahogarse tarda ~15s y el cron tarda minutos. Estos eventos disparan el escape EN el bot.
  // REFLEJO AUTO DESACTIVADO (bucle entra/sale 03:42): bot.on('breath', ()=>{ reflejo(bot); });
  // REFLEJO AUTO DESACTIVADO (bucle entra/sale 03:42): bot.on('health', ()=>{ reflejo(bot); });
  // REFLEJO DE COMBATE: con fisica apagada el bot es estatua indefensa. Si un hostil lo golpea cerca, pelea el solo.
  const HOSTILES_REFS = ['zombie','skeleton','spider','creeper','slime','witch','enderman','phantom','drowned','husk','stray','blaze','ghast','magma_cube','silverfish','endermite'];
  let peleando = false;
  // Pelear SIN caminar: lookAt + attack son paquetes de rotacion/ataque, no de posicion.
  // Paper valida el movimiento, no esto. El mob se acerca solo; nunca caminamos hacia el.
  // Pelear SIN caminar: lookAt + attack son rotacion/ataque, no posicion. Paper valida el movimiento.
  async function pelearQuieto(enemigo, ms = 30000) {
    if (peleando || !enemigo) return;
    peleando = true;
    console.log('[cam] pelea inicio', enemigo.name);
    try {
      const arma = bot.inventory.items().find(i=>/_sword$/.test(i.name)) || bot.inventory.items().find(i=>/_axe$/.test(i.name));
      if (arma) { try { await withTimeout(bot.equip(arma,'hand'),3000); } catch(e) {} }
      const fin = Date.now() + ms;
      while (Date.now() < fin && enemigo && bot.entities[enemigo.id] && bot.entity?.position && bot.health > 0) {
        const d = bot.entity.position.distanceTo(enemigo.position);
        await bot.lookAt(enemigo.position.clone().offset(0, enemigo.height || 1, 0));
        if (d <= 3) await bot.attack(enemigo);   // solo ataca en alcance, nunca camina
        await new Promise(r => setTimeout(r, 500));
      }
    } catch (e) {
      console.log('[cam] pelea fallo', e.message);
    } finally {
      peleando = false;
      console.log('[cam] pelea fin', enemigo.name, bot.entities[enemigo.id] ? 'sigue vivo' : 'muerto', 'hp', bot.health);
    }
  }
  // COMBATE REACTIVADO pero QUIETO: pelearQuieto solo rota y ataca (sin caminar,
  // sin encender fisica). El kick anterior venia de caminar con fisica, no del ataque.
  function hostilCercano() {
    if (!bot.entity?.position) return null;
    return bot.nearestEntity(x => x.type === 'mob' && HOSTILES_REFS.includes(x.name) && x.position && x.position.distanceTo(bot.entity.position) <= 4);
  }
  bot.on('entityHurt', (e) => {
    if (!bot.entity || !e || e.id !== bot.entity.id) return;
    // Calma post-spawn (misma ventana que el loop basal): no pelear en los
    // primeros segundos tras spawnear/respawnear; el kick entraba por el
    // primer lookAt/attack con la entidad recien sincronizada.
    try { if (globalThis.__emberSpawnAt && Date.now() - globalThis.__emberSpawnAt < 30000) return; } catch(_e) {}
    const enemigo = hostilCercano();
    if (enemigo) pelearQuieto(enemigo);
  });
  process.on('uncaughtException', e => { console.error('[cam] uncaught:', e.stack); process.exit(1) });
}
// --- API local del skill "OpenClaw Minecraft" (/v1), mismo proceso/bot estable ---
const apiTokens = new Map();
let apiBot = null;
function apiSend(res, code, obj){ const b=JSON.stringify(obj); res.writeHead(code,{'Content-Type':'application/json','Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type,Authorization','Access-Control-Allow-Methods':'GET,POST,OPTIONS'}); res.end(b); }
function apiBody(req){ return new Promise(r=>{ let d=''; req.on('data',c=>d+=c); req.on('end',()=>{ try{ r(d?JSON.parse(d):{}); }catch(e){ r({}); } }); }); }
async function apiRunAction(bot, act){
  const p=act.params||{}; const timeoutMs=Number(act.timeoutMs||15000);
  const once=async()=>{
    if(act.action==='chat'){ const txt = p.text ?? p.message ?? ''; bot.chat(String(txt).slice(0,100)); return 'dicho'; }
    if(act.action==='jump'){ return await conFisica(bot, async()=>{ bot.setControlState('jump',true); await sleep(Number(p.durationMs||350)); return 'salto'; }); }
    if(act.action==='move'){ return await conFisica(bot, async()=>{ if(p.forward)bot.setControlState('forward',true); if(p.back)bot.setControlState('back',true); if(p.left)bot.setControlState('left',true); if(p.right)bot.setControlState('right',true); await sleep(Number(p.durationMs||500)); return 'movido'; }); }
    if(act.action==='move_relative'){ return await conFisica(bot, async()=>{ if(p.forward)bot.setControlState('forward',true); if(p.back)bot.setControlState('back',true); if(p.left)bot.setControlState('left',true); if(p.right)bot.setControlState('right',true); await sleep(Number(p.durationMs||600)); return 'relativo ok'; }); }
    if(act.action==='move_to'){ const {Vec3}=require('vec3'); const destino=new Vec3(Number(p.x),Number(p.y ?? bot.entity.position.y),Number(p.z)); const radius=(act.stopCondition&&act.stopCondition.radius)||1.5; return await gotoSeguro(bot, destino, radius, timeoutMs); }
    if(act.action==='dig'){ const b=bot.blockAt(new (require('vec3').Vec3)(Number(p.x),Number(p.y),Number(p.z))); if(!b||b.name==='air') throw new Error('sin bloque'); await withTimeout(bot.dig(b),Math.min(timeoutMs,20000)); return 'piqué '+b.name; }
    if(act.action==='place'){ const n=String(p.item||'').replace(/^minecraft:/,''); const it=bot.inventory.items().find(i=>i.name===n); if(!it) throw new Error('sin '+n); await withTimeout(bot.equip(it,'hand'),4000); const ref=bot.blockAt(new (require('vec3').Vec3)(Number(p.x),Number(p.y),Number(p.z))); await withTimeout(bot.placeBlock(ref,new (require('vec3').Vec3)(0,1,0)),6000); return 'puse '+n; }
    if(act.action==='equip'){ const n=String(p.item||'').replace(/^minecraft:/,''); const it=bot.inventory.items().find(i=>i.name===n); if(!it) throw new Error('sin '+n); await withTimeout(bot.equip(it,'hand'),4000); return 'equipe '+n; }
    if(act.action==='use_item'){ await withTimeout(bot.consume(),5000).catch(()=>bot.activateItem()); return 'usado'; }
    if(act.action==='attack'){ const mobs=['zombie','skeleton','spider','creeper','slime','witch','enderman','phantom','drowned','husk','stray','blaze','ghast','magma_cube','silverfish','endermite']; let t=null; if(p.target&&String(p.target).startsWith('player:')) t=bot.players[String(p.target).slice(7)]?.entity; else t=bot.nearestEntity(e=>mobs.includes(e.name)&&e.type==='mob'&&e.position.distanceTo(bot.entity.position)<10); if(!t) throw new Error('sin objetivo'); return await conFisica(bot, async()=>{ await gotoSimple(bot, t.position, 1.5, 6000); await withTimeout(bot.attack(t),2500).catch(()=>{}); return 'ataqué '+(t.name||''); }); }
    if(act.action==='follow'){ const u=String(p.target||'').replace(/^player:/,''); const t=bot.players[u]?.entity; if(!t) throw new Error('jugador no visible'); const dist=Number(p.distance||3); return await conFisica(bot, async()=>{ const fin=Date.now()+Number(p.timeoutMs||8000); let ok=false; while(Date.now()<fin){ const tt=bot.players[u]?.entity; if(!tt) throw new Error('jugador se fue'); if(bot.entity.position.distanceTo(tt.position)<=dist){ ok=true; break; } await gotoSimple(bot, tt.position, dist, 3000); } return ok?('siguiendo a '+u):('error: follow timeout cerca de '+u); }); }
    return 'desconocida'; };
  if(act.mode==='loop'){ const n=Number(act.maxIterations||3), iv=Number(act.intervalMs||1000); let last=''; for(let i=0;i<n;i++){ last=await once(); await sleep(iv);} return last; }
  return await withTimeout(once(), timeoutMs+5000);
}
function apiState(bot){
  if(!bot||!bot.entity) return {connected:false,health:null,hunger:null,position:null,inventory:[],nearby:{entities:[],blocks:[],players:[]},metadata:{currentTaskId:null,queueLength:0}};
  const md=mcDataOf(bot); const blocks=[];
  for(const n of ['oak_log','birch_log','spruce_log','diamond_ore','iron_ore','coal_ore','water','lava']){ try{ const id=md.blocksByName[n]?.id; if(id!=null) for(const p of bot.findBlocks({matching:id,maxDistance:16,count:3})) blocks.push({name:n,x:Math.round(p.x),y:p.y,z:Math.round(p.z)}); }catch(e){} }
  return {connected:true,username:bot.username,version:bot.version,health:bot.health,hunger:bot.food,position:{x:Math.round(bot.entity.position.x*10)/10,y:bot.entity.position.y,z:Math.round(bot.entity.position.z*10)/10},inventory:bot.inventory.items().map(i=>({name:i.name,count:i.count})),nearby:{entities:[],blocks,players:Object.values(bot.players).map(p=>p.username).filter(u=>u!==bot.username)},metadata:{currentTaskId:null,queueLength:0}};
}
const apiServer = http.createServer(async (req,res)=>{
  try{
    const url=new URL(req.url,`http://${req.headers.host||'localhost'}`); const path=url.pathname;
    if(req.method==='OPTIONS'){ apiSend(res,204,{}); return; }
    if(path==='/v1/auth/open/register'&&req.method==='POST'){ const b=await apiBody(req); const t='local-'+crypto.randomBytes(24).toString('hex'); apiTokens.set(t,b.agentName||'agent'); return apiSend(res,200,{accessToken:t,tokenType:'Bearer'}); }
    const tok=(req.headers.authorization||'').replace(/^Bearer\s+/i,'');
    if(!apiTokens.has(tok)) return apiSend(res,401,{error:'unauthorized'});
    if(path==='/v1/bots'&&req.method==='POST'){ const b=await apiBody(req); return apiSend(res,201,{botId:b.botId||'embercam',username:b.username||'EmberCam',created:true}); }
    const m=path.match(/^\/v1\/bots\/([^\/]+)\/(connect|state|act-batch|disconnect)$/);
    if(!m) return apiSend(res,404,{error:'ruta no encontrada'});
    if(m[2]==='connect'&&req.method==='POST'){ return apiSend(res,200,{ok:true,already:!!apiBot,state:apiState(apiBot)}); }
    if(m[2]==='state'&&req.method==='GET'){ return apiSend(res,200,apiState(apiBot)); }
    if(m[2]==='act-batch'&&req.method==='POST'){ if(!apiBot||!apiBot.entity) return apiSend(res,409,{error:'bot no conectado'}); const b=await apiBody(req); const actions=Array.isArray(b.actions)?b.actions:[]; const results=[]; for(let i=0;i<actions.length;i++){ try{ const r=await apiRunAction(apiBot,actions[i]); results.push({index:i,action:actions[i].action,ok:true,result:r}); }catch(e){ results.push({index:i,action:actions[i].action,ok:false,error:e.message}); break; } } return apiSend(res,200,{taskId:'t'+Date.now(),results,state:apiState(apiBot)}); }
    if(m[2]==='disconnect'){ return apiSend(res,200,{ok:true,nota:'disconnect ignorado en modo integrado (el bot sigue)'}); }
    return apiSend(res,404,{error:'metodo no soportado'});
  }catch(e){ return apiSend(res,500,{error:e.message}); }
});
apiServer.on('error',e=>console.error('[api] error (ignorado):',e.message));
try{ apiServer.listen(API_PORT,'127.0.0.1',()=>console.log(`[api] OpenClaw Minecraft local en http://127.0.0.1:${API_PORT}/v1`)); }catch(e){}
// apiBot se asigna en el handler spawn de arriba.
// Mata viewers huerfanos de arranque previo para liberar el puerto 3000
try { require('child_process').execSync("fuser -k 3000/tcp 2>/dev/null || true"); } catch(e) {}
start();
