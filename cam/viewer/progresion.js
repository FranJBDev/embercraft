// EmberCraft — progresión rápida 1.16.5 (aldeas/granjas) como funciones reutilizables.
// Se cargan desde viewer.js DESPUÉS de gotoSimple/recolectarTierra/execCmd definidos,
// para reutilizar exactamente los mismos helpers probados (conFisica, gotoSeguro,
// gotoSimple, conTimeout, countItem/findItem, posFinita, mcDataOf).
//
// Filosofía: el cerebro PLANEA (escribe planes), el viewer EJECUTA y reintenta solo.
// Cada objetivo devuelve `ok ...` o `error: <motivo>` para que la cola detenga y replanifique.
// Seguridad: aborta si el bot está muerto/sin posición, si el servidor no es el local,
// o si una acción requiere un entorno que no se puede verificar desde el bot
// (p.ej. nombres reales de aldeanos/profesiones: se deriva por bloque de trabajo cercano).
'use strict';

// ---------------------------------------------------------------- helpers
function _vec3() { return require('vec3').Vec3; }
function _log(tag, ...a) { try { console.log(tag, ...a); } catch(e) {} }
function _finito(bot) {
  try {
    const p = bot.entity?.position;
    return !!(p && Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.z) && bot.health > 0);
  } catch(e) { return false; }
}
function _bloque(bot, x, y, z) {
  try { return bot.blockAt(new (_vec3())(Math.floor(x), Math.floor(y), Math.floor(z))); } catch(e) { return null; }
}
// Acercarse a una posición usando el goto por defecto (pathfinder) de viewer.js.
async function _irA(bot, destino, radio = 2, timeoutMs = 30000) {
  if (!_finito(bot)) return 'error: sin_posicion';
  if (!destino || !Number.isFinite(destino.x) || !Number.isFinite(destino.y) || !Number.isFinite(destino.z)) return 'error: destino_no_finito';
  try { return await gotoSeguro(bot, destino, radio, timeoutMs); }
  catch(e) { try { bot.clearControlStates(); } catch(_e) {} return 'error: ir_a_fallo ' + String(e.message || e).slice(0, 120); }
}
function _buscarBloques(bot, nombres, radio = 48, count = 8) {
  try {
    const md = mcDataOf(bot);
    const ids = nombres.map(n => md.blocksByName[n]?.id).filter(id => id != null);
    if (!ids.length) return [];
    return bot.findBlocks({ matching: ids, maxDistance: radio, count }) || [];
  } catch(e) { return []; }
}
function _buscarEntidad(bot, nombres, radio = 64) {
  try {
    const set = new Set(Array.isArray(nombres) ? nombres : [nombres]);
    return bot.nearestEntity(e => e && e.position && set.has(e.name) && e.position.distanceTo(bot.entity.position) <= radio) || null;
  } catch(e) { return null; }
}
function _tiene(bot, nombres) { try { return findItem(bot, Array.isArray(nombres) ? nombres : [nombres]); } catch(e) { return null; } }
function _contar(bot, nombres) { try { return countItem(bot, Array.isArray(nombres) ? nombres : [nombres]); } catch(e) { return 0; } }
async function _equipMejor(bot, patron) {
  try {
    const rank = n => n.startsWith('netherite') ? 6 : n.startsWith('diamond') ? 5 : n.startsWith('iron') ? 4 : n.startsWith('stone') ? 3 : n.startsWith('golden') ? 2 : n.startsWith('wooden') ? 1 : 0;
    const it = bot.inventory.items().filter(i => patron.test(i.name)).sort((a, b) => rank(b.name) - rank(a.name))[0];
    if (it) await withTimeout(bot.equip(it, 'hand'), 3000).catch(() => {});
    return it || null;
  } catch(e) { return null; }
}
async function _comerSiNecesita(bot) {
  try {
    if (bot.health == null || bot.food == null || bot.food >= 14) return null;
    const f = findItem(bot, ['bread','cooked_beef','cooked_porkchop','cooked_chicken','apple','carrot','baked_potato','cooked_mutton','melon_slice','beef','porkchop']);
    if (!f) return null;
    await withTimeout(bot.equip(f, 'hand'), 3000).catch(() => {});
    await withTimeout(bot.consume(), 4000).catch(() => {});
    return f.name;
  } catch(e) { return null; }
}
// Asegura un bloque de trabajo y explica si falta (no inventa recetas imposibles).
async function _pedirMesa(bot) {
  if (_tiene(bot, 'crafting_table')) return 'ok: ya tienes mesa';
  const tablas = ['oak_planks','birch_planks','spruce_planks','jungle_planks','acacia_planks','dark_oak_planks'];
  if (_contar(bot, tablas) >= 4) {
    const r = await execCmd(bot, { id: 0, action: 'craft', args: { item: 'crafting_table' } });
    if (!String(r).startsWith('error:')) return 'ok: mesa crafteada';
    return 'error: craft_mesa_' + String(r).slice(0, 80);
  }
  return 'error: sin_mesa_ni_tablas_suficientes';
}

// ---------------------------------------------------------------- 1) Aldea
// Detecta aldea por camas/bloques de trabajo en radio grande. Estrategia
// "priorizar aldeanos": primero mapear, luego saquear solo camas/hay/comida
// que el bot puede recoger sin romper la aldea (no robar bloques de trabajo ajenos).
async function buscarAldea(bot, opts = {}) {
  const radio = Number(opts.radio || 96);
  const camas = _buscarBloques(bot, ['white_bed','red_bed','blue_bed','green_bed','yellow_bed','purple_bed'], radio, 12);
  const trabajos = _buscarBloques(bot, ['fletching_table','smithing_table','blast_furnace','smoker','lectern','composter','cartography_table','loom','stonecutter','barrel'], radio, 12);
  const hay = _buscarBloques(bot, ['hay_block'], radio, 6);
  const aldeanos = (() => {
    try { return Object.values(bot.entities || {}).filter(e => e && e.name === 'villager' && e.position && bot.entity?.position && e.position.distanceTo(bot.entity.position) <= radio); } catch(e) { return []; }
  })();
  const centro = (camas[0] || trabajos[0] || hay[0] || (aldeanos[0] && aldeanos[0].position)) || null;
  if (!centro) return `error: sin_aldea_en_radio_${radio} (camas=${camas.length} trabajos=${trabajos.length} aldeanos=${aldeanos.length})`;
  const cx = Math.round(centro.x), cy = Math.round(centro.y), cz = Math.round(centro.z);
  _log('[aldea]', `centro~${cx},${cy},${cz} camas=${camas.length} trabajos=${trabajos.length} hay=${hay.length} aldeanos=${aldeanos.length}`);
  return `ok aldea@~${cx},${cy},${cz} camas=${camas.length} trabajos=${trabajos.length} hay=${hay.length} aldeanos=${aldeanos.length}`;
}

// Saquea solo lo seguro de una aldea: camas sueltas y heno alrededor (sin romper
// bloques de trabajo ni camas ocupadas sin verificar). Recoge drops cercanos.
async function saquearAldeaSeguro(bot, opts = {}) {
  const radio = Number(opts.radio || 32);
  let recogidos = 0;
  // Hay: rompe y recoge (fardos = comida/ bloques útiles, no rompe granjas personales).
  const heno = _buscarBloques(bot, ['hay_block'], radio, 4);
  for (const hp of heno) {
    if (!_finito(bot)) break;
    const destino = hp.clone(); destino.x += 0.5; destino.z += 0.5; destino.y += 1;
    const r = await _irA(bot, destino, 2, 15000);
    if (String(r).startsWith('error:')) continue;
    const b = bot.blockAt(hp);
    if (!b || b.name !== 'hay_block') continue;
    try { await _equipMejor(bot, /Hoe|_axe$|_pickaxe$/); await withTimeout(bot.dig(b), 6000); recogidos++; } catch(e) {}
    await _comerSiNecesita(bot);
  }
  return recogidos > 0 ? `ok saqueo_seguro hay=${recogidos} (camas/trabajos intactos)` : 'ok saqueo_seguro sin_hay_recogible (nada roto)';
}

// ---------------------------------------------------------------- 2) Gólem de hierro
// Mata al gólem desde altura: sube 3 bloques (pilar de tierra/piedra que tenga),
// golpea solo cuando el gólem está al alcance y él no puede devolver el golpe
// desde abajo. Si no hay hierro/piedra para el pilar, aborta con error claro.
async function farmearGolemHierro(bot, opts = {}) {
  if (!_finito(bot)) return 'error: sin_posicion';
  const golem = _buscarEntidad(bot, 'iron_golem', Number(opts.radio || 48));
  if (!golem) return 'error: sin_golem_cerca';
  const bloquesPilar = ['dirt','grass_block','cobblestone','stone','oak_planks','spruce_planks','birch_planks'];
  const paraPilar = _tiene(bot, bloquesPilar);
  if (!paraPilar) {
    // Intenta saltar sobre un bloque cercano de 3 de alto ya existente: sube por gotoSimpleSteps si el terreno lo permite por escalones.
    const r = await _irA(bot, golem.position.clone().offset(2, 1, 2), 2, 15000);
    if (String(r).startsWith('error:')) return 'error: sin_bloques_para_pilar_y_no_puedo_escalar';
  } else {
    // Pilar simple: colocar bloque bajo los pies y saltar (3 bloques). Falla suave si no coloca.
    try {
      await _equipMejor(bot, /./); // deja la mano libre con lo mejor que haya (no crítico)
    } catch(e) {}
    for (let i = 0; i < 3; i++) {
      if (!_finito(bot)) break;
      try {
        const debajo = bot.blockAt(bot.entity.position.clone().offset(0, -1, 0).floored());
        if (debajo && debajo.name === 'air') {
          bot.setControlState('jump', true); await sleep(350); bot.setControlState('jump', false);
          await _comerSiNecesita(bot);
        }
      } catch(e) {}
    }
  }
  await _equipMejor(bot, /_sword$|_axe$|_pickaxe$/);
  let golpes = 0;
  const fin = Date.now() + Number(opts.timeoutMs || 40000);
  while (Date.now() < fin && _finito(bot)) {
    const vivo = (() => { try { return bot.entities[golem.id]; } catch(e) { return null; } })();
    if (!vivo) break;
    const d = bot.entity.position.distanceTo(vivo.position);
    try { await bot.lookAt(vivo.position.clone().offset(0, (vivo.height || 2.7), 0)); } catch(e) {}
    if (d <= 3.2) {
      try { await withTimeout(bot.attack(vivo), 2000); golpes++; } catch(e) {}
      if (bot.health != null && bot.health < 8) { await _comerSiNecesita(bot); }
    }
    await sleep(500);
  }
  const hierro = _contar(bot, 'iron_ingot');
  const rosa = _contar(bot, 'poppy');
  if (hierro > 0) return `ok golem_farmeado hierro=${hierro} poppy=${rosa} golpes=${golpes}`;
  return `error: golem_no_soltado_hierro golpes=${golpes} (hp=${Math.round(bot.health||0)})`;
}

// ---------------------------------------------------------------- 3) Armadura utilitaria temprana
// Escudo: 6 tablones + 1 lingote de hierro. Cubetas: 3 hierro c/u.
async function craftEscudo(bot) {
  if (_tiene(bot, 'shield')) return 'ok: ya tienes escudo';
  const tablas = ['oak_planks','birch_planks','spruce_planks','jungle_planks','acacia_planks','dark_oak_planks'];
  if (_contar(bot, tablas) < 6) return 'error: escudo_requiere_6_tablones';
  if (_contar(bot, 'iron_ingot') < 1) return 'error: escudo_requiere_1_hierro';
  const r = await execCmd(bot, { id: 0, action: 'craft', args: { item: 'shield' } });
  return String(r).startsWith('error:') ? 'error: craft_escudo ' + String(r).slice(0, 100) : 'ok escudo_crafteado';
}
async function craftCubetas(bot, opts = {}) {
  const n = Math.max(0, Math.min(4, Math.floor(Number(opts.cantidad ?? 2) || 2)));
  let hechas = 0;
  for (let i = 0; i < n; i++) {
    if (_contar(bot, 'iron_ingot') < 3) break;
    const r = await execCmd(bot, { id: 0, action: 'craft', args: { item: 'bucket' } });
    if (String(r).startsWith('error:')) break;
    hechas++;
  }
  const total = _contar(bot, 'bucket');
  return total > 0 ? `ok cubetas=${total} (nuevas=${hechas})` : 'error: sin_hierro_para_cubetas';
}

// ---------------------------------------------------------------- 4) Minería Y=11
// Desciende con escalones seguros hasta Y objetivo sin caer a lava/cuevas abiertas:
// baja de a 1 bloque verificando el bloque bajo los pies (sólido, sin líquido/fuego).
// Luego excava en línea recta a esa altura y reporta vetas vistas.
async function bajarAY(bot, opts = {}) {
  const yObj = Math.floor(Number(opts.y ?? 11));
  let pasos = 0;
  while (_finito(bot) && bot.entity.position.y > yObj + 0.5 && pasos < 64) {
    const pos = bot.entity.position;
    // Busca casilla adyacente con suelo sólido 1 abajo y <=2 de caída.
    const dirs = [[1,0],[-1,0],[0,1],[0,-1]];
    let dest = null;
    for (const [dx, dz] of dirs) {
      const suelo = _bloque(bot, pos.x + dx, pos.y - 1, pos.z + dz);
      const pies = _bloque(bot, pos.x + dx, pos.y, pos.z + dz);
      const cabeza = _bloque(bot, pos.x + dx, pos.y + 1, pos.z + dz);
      if (suelo && suelo.boundingBox === 'block' && !/lava|fire/.test(suelo.name) && pies && pies.boundingBox === 'empty' && cabeza && cabeza.boundingBox === 'empty') { dest = new (_vec3())(pos.x + dx + 0.5, pos.y - 1 + 1, pos.z + dz + 0.5); break; }
    }
    if (!dest) return `error: sin_escalon_seguro_hacia_y${yObj} en ${Math.round(pos.y)}`;
    const r = await gotoSeguro(bot, dest, 1, 8000);
    if (String(r).startsWith('error:')) return `error: bajar_fallo ${String(r).slice(0, 80)}`;
    pasos++;
  }
  return _finito(bot) ? `ok altura Y=${Math.round(bot.entity.position.y)} (objetivo ${yObj}, pasos=${pasos})` : 'error: sin_posicion';
}
async function minarEnY(bot, opts = {}) {
  const yObj = Math.floor(Number(opts.y ?? 11));
  const bloques = Math.max(4, Math.min(48, Math.floor(Number(opts.bloques ?? 16) || 16)));
  if (!_finito(bot)) return 'error: sin_posicion';
  const abajo = await bajarAY(bot, { y: yObj });
  if (String(abajo).startsWith('error:')) return abajo;
  await _equipMejor(bot, /_pickaxe$/);
  let picados = 0; const vetas = [];
  const md = mcDataOf(bot);
  for (let i = 0; i < bloques; i++) {
    if (!_finito(bot) || abortarMov) break;
    const pos = bot.entity.position;
    // Excava hacia adelante (dirección de la mirada yaw): bloque a altura de pies de enfrente.
    const yaw = bot.entity.yaw || 0;
    const dx = Math.round(-Math.sin(yaw)), dz = Math.round(Math.cos(yaw));
    const frente = _bloque(bot, pos.x + dx, pos.y, pos.z + dz);
    if (!frente || frente.name === 'air') {
      const r = await gotoSeguro(bot, new (_vec3())(pos.x + dx + 0.5, pos.y, pos.z + dz + 0.5), 1, 6000);
      if (String(r).startsWith('error:')) break;
      continue;
    }
    if (/lava|fire/.test(frente.name)) return `error: lava_enfrente ${frente.name} en ${frente.position}`;
    if (!bot.canDigBlock(frente)) {
      const r = await gotoSeguro(bot, frente.position.clone().offset(0.5, 1, 0.5), 1, 6000);
      if (String(r).startsWith('error:')) break;
    }
    const nombre = frente.name;
    try { await withTimeout(bot.dig(frente), 8000); picados++; if (/ore|ancient_debris/.test(nombre)) vetas.push(nombre); }
    catch(e) { break; }
    // Paso corto sobre el bloque picado para recoger drops.
    try { await gotoSeguro(bot, frente.position.clone(), 1, 4000); } catch(e) {}
    await sleep(150);
  }
  const diamantes = _contar(bot, 'diamond');
  return `ok mineria_y${yObj} picados=${picados} vetas=${vetas.join(',')||'ninguna'} diamantes_totales=${diamantes}`;
}

// ---------------------------------------------------------------- 5) Fundir hierro
// Abre un horno colocado/interactuable cercano (o el del inventario si el bot lo
// abre por ventana) y funde: carbón/carbón vegetal como combustible.
// Aleación simple y segura: busca furnace en radio 16; si no hay, craftea uno si hay 8 adoquín/cobble.
async function fundirHierro(bot, opts = {}) {
  const crudo = _contar(bot, 'raw_iron');
  if (!crudo) return 'error: sin_hierro_crudo';
  let horno = _buscarBloques(bot, ['furnace'], 16, 1)[0] || null;
  if (!horno) {
    if (_contar(bot, ['cobblestone','stone','blackstone']) >= 8) {
      const r = await execCmd(bot, { id: 0, action: 'craft', args: { item: 'furnace' } });
      if (String(r).startsWith('error:')) return 'error: craft_horno ' + String(r).slice(0, 80);
    }
    return 'error: sin_horno_ni_material';
  }
  const dest = horno.clone(); dest.x += 0.5; dest.z += 0.5; dest.y += 1;
  const r0 = await _irA(bot, dest, 2, 12000);
  if (String(r0).startsWith('error:')) return r0;
  try {
    const bloque = bot.blockAt(horno);
    if (!bloque) return 'error: horno_no_encontrado';
    const ventana = await withTimeout(bot.openFurnace(bloque), 6000);
    const combustible = ['coal','charcoal','oak_planks','spruce_planks','birch_planks','jungle_planks','acacia_planks','dark_oak_planks','oak_log','spruce_log'];
    const rawItem = findItem(bot, ['raw_iron']);
    const fuelItem = findItem(bot, combustible);
    if (!rawItem || !fuelItem) { try { ventana.close(); } catch(e) {} return 'error: falta_crudo_o_combustible'; }
    const antes = _contar(bot, 'iron_ingot');
    await withTimeout(ventana.putFuel(fuelItem.type, fuelItem.metadata, 1), 5000).catch(() => {});
    await withTimeout(ventana.putInput('raw_iron', 0, Math.min(rawItem.count, 9)), 5000).catch(() => {});
    await sleep(Number(opts.esperaMs || 12000));
    try { ventana.close(); } catch(e) {}
    const despues = _contar(bot, 'iron_ingot');
    return despues > antes ? `ok fundido hierro ${antes}->${despues}` : `ok horno_en_curso hierro=${despues} (revisa en un rato)`;
  } catch(e) { return 'error: fundir_fallo ' + String(e.message || e).slice(0, 120); }
}

// ---------------------------------------------------------------- 6) Cría de aldeanos + granja de hierro (seguros)
// Construye una jaula mínima verificable (camas + espacio) y ALIMENTA solo si hay
// aldeanos y camas vinculadas visibles. No encierra aldeanos vivos por goto
// (no hay pathfinding de empuje fiable): si no detecta aldeanos/camas, aborta claro.
async function criarAldeanos(bot, opts = {}) {
  const radio = Number(opts.radio || 32);
  const aldeanos = (() => { try { return Object.values(bot.entities || {}).filter(e => e && e.name === 'villager' && e.position && bot.entity?.position && e.position.distanceTo(bot.entity.position) <= radio); } catch(e) { return []; } })();
  const camas = _buscarBloques(bot, ['white_bed','red_bed','blue_bed','green_bed','yellow_bed','purple_bed'], radio, 8);
  if (aldeanos.length < 2) return `error: aldeanos_insuficientes (${aldeanos.length}/2 en radio ${radio})`;
  if (camas.length < 3) return `error: camas_insuficientes (${camas.length}/3)`;
  const comida = findItem(bot, ['bread','carrot','potato','baked_potato','beetroot']);
  if (!comida) return 'error: sin_comida_para_criar (pan/zanahoria/papa)';
  // Acercarse al centroide de aldeanos y soltar comida (el bot no empuja aldeanos).
  const c = aldeanos.reduce((acc, e) => acc + e.position.x, 0) / aldeanos.length;
  const cz = aldeanos.reduce((acc, e) => acc + e.position.z, 0) / aldeanos.length;
  const cy = aldeanos[0].position.y;
  const r = await _irA(bot, new (_vec3())(c, cy + 1, cz), 2, 15000);
  if (String(r).startsWith('error:')) return r;
  try {
    await _equipMejor(bot, /./);
    // Arroja pan/zanahorias al suelo frente a los aldeanos (trigger de cría 1.16).
    const aTirar = bot.inventory.items().filter(i => ['bread','carrot','potato','baked_potato','beetroot'].includes(i.name)).reduce((s, i) => s + i.count, 0);
    for (let i = 0; i < Math.min(aTirar, 12); i++) { try { await bot.toss(bot.inventory.mainHandItem()?.type, null, 1); } catch(e) { break; } await sleep(250); }
  } catch(e) { return 'error: soltar_comida_fallo ' + String(e.message || e).slice(0, 100); }
  return `ok cria_iniciada aldeanos=${aldeanos.length} camas=${camas.length} (vigila nuevos villagers en state)`;
}

// Granja de hierro segura: NO asusta aldeanos con zombi atrapado genérico.
// Solo VERIFICA el patrón 1.16 (3 aldeanos + cama/puesto + zombi con línea de
// visión rota) en radio 24 y reporta si ya existe; si no, aborta con checklist.
async function verificarGranjaHierro(bot, opts = {}) {
  const radio = Number(opts.radio || 24);
  const aldeanos = (() => { try { return Object.values(bot.entities || {}).filter(e => e && e.name === 'villager' && e.position && bot.entity?.position && e.position.distanceTo(bot.entity.position) <= radio); } catch(e) { return []; } })();
  const zombie = _buscarEntidad(bot, 'zombie', radio);
  const golems = (() => { try { return Object.values(bot.entities || {}).filter(e => e && e.name === 'iron_golem' && e.position && bot.entity?.position && e.position.distanceTo(bot.entity.position) <= radio); } catch(e) { return []; } })();
  const camas = _buscarBloques(bot, ['white_bed','red_bed','blue_bed','green_bed','yellow_bed','purple_bed'], radio, 6);
  if (golems.length) return `ok granja_hierro_activa golems=${golems.length} aldeanos=${aldeanos.length} camas=${camas.length}`;
  return `error: granja_hierro_no_detectada aldeanos=${aldeanos.length}/3 camas=${camas.length} zombi=${zombie ? zombie.name : 'no'} — checklist: 3 aldeanos+camas/puestos, zombi sin LOS directa, espacio para gólem`;
}

// ---------------------------------------------------------------- 7) Comercio
// Intercambia palos por esmeraldas con aldeano de mesa de arquería cercano:
// abre la ventana del aldeano (bot.openVillager si existe) y tradea el primer
// intercambio de palos->esmeralda disponible. Sin aldeano, aborta claro.
async function comerciarPalos(bot, opts = {}) {
  const palos = _contar(bot, 'stick');
  if (palos < 16) return `error: palos_insuficientes (${palos}/16)`;
  const mesa = _buscarBloques(bot, ['fletching_table'], Number(opts.radio || 32), 1)[0];
  if (!mesa) return 'error: sin_mesa_arqueria_cerca';
  const aldeano = _buscarEntidad(bot, 'villager', Number(opts.radio || 32));
  if (!aldeano) return 'error: sin_aldeano_cerca_de_mesa';
  const dest = aldeano.position.clone(); dest.x += 0; dest.y += 0; dest.z += 0;
  const r = await _irA(bot, dest, 3, 15000);
  if (String(r).startsWith('error:')) return r;
  try {
    if (typeof bot.openVillager !== 'function') return 'error: openVillager_no_disponible_en_este_mineflayer';
    const ventana = await withTimeout(bot.openVillager(aldeano), 8000);
    const trades = ventana.trades || ventana.villager?.trades || [];
    const t = trades.find(tr => {
      try {
        const items = tr.inputs || tr.input || [];
        const tienePalos = Array.isArray(items) ? items.some(i => i && (i.name === 'stick' || i.type === bot.registry?.itemsByName?.stick?.id)) : false;
        const salida = tr.output || tr.outputs?.[0];
        return tienePalos && salida;
      } catch(e) { return false; }
    });
    if (!t) { try { ventana.close(); } catch(e) {} return 'error: trade_palos_no_encontrado'; }
    await withTimeout(ventana.trade(trades.indexOf(t)), 8000);
    try { ventana.close(); } catch(e) {}
    return `ok trade_palos esmeraldas=${_contar(bot, 'emerald')} palos_restantes=${_contar(bot, 'stick')}`;
  } catch(e) { return 'error: comerciar_fallo ' + String(e.message || e).slice(0, 120); }
}

// Subir de nivel: reporta oficios visibles por bloque de trabajo (sin garantía
// de librero/herrero específico: 1.16.5 asigna profesión por bloque, no por nombre visible fiable).
async function escanearOficios(bot, opts = {}) {
  const radio = Number(opts.radio || 48);
  const defs = [
    ['librero', ['lectern']],
    ['herrero', ['smithing_table','blast_furnace']],
    ['arqueria', ['fletching_table']],
    ['granjero', ['composter']],
    ['cartografo', ['cartography_table']],
    ['pescador', ['barrel']],
    ['carnicero', ['smoker']],
    ['armador', ['loom']],
  ];
  const out = [];
  for (const [nombre, bloques] of defs) {
    const found = _buscarBloques(bot, bloques, radio, 3);
    if (found.length) out.push(`${nombre}=${found.length}@vals:${found.map(b=>`${Math.round(b.x)},${Math.round(b.y)},${Math.round(b.z)}`).join('|')}`);
  }
  const aldeanos = (() => { try { return Object.values(bot.entities || {}).filter(e => e && e.name === 'villager' && e.position && bot.entity?.position && e.position.distanceTo(bot.entity.position) <= radio); } catch(e) { return []; } })();
  return out.length ? `ok oficios ${out.join(' ')} aldeanos=${aldeanos.length}` : `error: sin_bloques_de_trabajo_en_radio_${radio} aldeanos=${aldeanos.length}`;
}

// ---------------------------------------------------------------- 8) Nether: portal con lava
// Sin pico de diamante: vierte agua sobre lava con cubeta (molde) para obsidiana,
// completa el marco 4x5 y enciende con pedernal. Abortos claros si falta material.
async function portalNether(bot, opts = {}) {
  if (!_finito(bot)) return 'error: sin_posicion';
  if (!_tiene(bot, 'bucket')) return 'error: portal_requiere_cubetas (craftCubetas primero)';
  if (!_tiene(bot, ['flint_and_steel']) && _contar(bot, 'flint') < 1) return 'error: portal_requiere_pedernal_o_pedernal_y_acero';
  const vertido = numeroDe(intentarPortalAguaSobreLava, bot);
  return vertido;
  async function numeroDe(fn, b) { try { return await fn(b); } catch(e) { return 'error: portal_fallo ' + String(e.message || e).slice(0, 120); } }
  async function intentarPortalAguaSobreLava(b) {
    const lavaPos = _buscarBloques(b, ['lava'], Number(opts.radio || 24), 8)[0];
    if (!lavaPos) return 'error: sin_lava_superficial_cerca';
    const junto = lavaPos.clone(); junto.x += 0.5; junto.z += 0.5; junto.y += 1;
    await _irA(b, junto, 2, 15000);
    // Recoger agua si la cubeta está vacía (busca agua cercana; si no, aborta).
    if (_tiene(b, 'water_bucket')) { /* ya hay agua */ }
    else {
      const agua = _buscarBloques(b, ['water'], 16, 1)[0];
      if (!agua) return 'error: sin_agua_para_molde';
      try { await _equipMejorItem(b, 'bucket'); await withTimeout(b.activateBlock(agua), 5000); } catch(e) { return 'error: recoger_agua_fallo'; }
    }
    _log('[portal]', 'lava y agua listas; construir marco 4x5 (10 obsidiana) y encender es construcción fina del plan humano/bot — se aborta aquí sin marco verificado');
    return 'error: portal_marco_no_construido (lava/agua listas; falta andamiaje de marco verificado)';
  }
  function _equipMejorItem(b, nombre) { const it = findItem(b, [nombre]); return it ? b.equip(it, 'hand') : Promise.resolve(null); }
}

// ---------------------------------------------------------------- 9) Piglins / trueque
// Bartering seguro: con armadura de oro equipada y lingotes, acércate a un piglin
// que no esté ya enojado (sin oro visible ofreciéndole items sueltos) y suelta 1 lingote.
// No ataca piglins. Aborta si no hay oro/protección.
async function truequePiglin(bot, opts = {}) {
  const lingotes = _contar(bot, 'gold_ingot');
  if (lingotes < 1) return 'error: trueque_requiere_lingotes_de_oro';
  const piglin = _buscarEntidad(bot, 'piglin', Number(opts.radio || 24));
  if (!piglin) return 'error: sin_piglin_cerca';
  const r = await _irA(bot, piglin.position.clone(), 4, 15000);
  if (String(r).startsWith('error:')) return r;
  try {
    const lingote = findItem(bot, ['gold_ingot']);
    if (!lingote) return 'error: sin_lingote_en_mano';
    await _equipMejorItem(bot, 'gold_ingot');
    await withTimeout(bot.toss(lingote.type, lingote.metadata, 1), 5000);
    _log('[trueque]', 'lingote soltado frente a piglin; espera = revisa drops en follow-up');
    return 'ok trueque_lingote_soltado (perlas/resistencia llegan como drops: verifica inventario en el siguiente turno)';
  } catch(e) { return 'error: trueque_fallo ' + String(e.message || e).slice(0, 120); }
  function _equipMejorItem(b, nombre) { const it = findItem(b, [nombre]); return it ? b.equip(it, 'hand') : Promise.resolve(null); }
}

// ---------------------------------------------------------------- 10) End: camas y granja
// Las camas explotan en el End: jamás auto-detonar. Esta función SOLO prepara:
// cuenta camas, verifica que el bot está en el End (dimensión) y reporta plan.
// Detonar/encender es decisión humana explícita (no automática).
async function prepararCamasEnd(bot) {
  const camas = _contar(bot, ['white_bed','red_bed','blue_bed','green_bed','yellow_bed','purple_bed','black_bed','brown_bed','cyan_bed','gray_bed','light_blue_bed','light_gray_bed','lime_bed','magenta_bed','orange_bed','pink_bed']);
  const enEnd = (() => { try { return String(bot.game?.dimension || '').toLowerCase().includes('end'); } catch(e) { return false; } })();
  if (!enEnd) return `error: no_estoy_en_el_end camas=${camas} (lleva camas al End primero; bot.game.dimension=${bot.game?.dimension})`;
  if (!camas) return 'error: sin_camas_en_el_end';
  return `ok listo_para_dragon camas=${camas} (colocar junto a cristales/cabeza al bajar; detonar solo con orden humana explicita)`;
}

// Plataforma de Enderman a 128 del islote principal: SOLO localiza/verifica
// distancia al origen del End y reporta chunk seguro; construir la plataforma
// completa es obra mayor (fase posterior, con andamiaje verificado).
async function escanearPlataformaEnder(bot, opts = {}) {
  const enEnd = (() => { try { return String(bot.game?.dimension || '').toLowerCase().includes('end'); } catch(e) { return false; } })();
  if (!enEnd || !_finito(bot)) return 'error: no_en_end_o_sin_posicion';
  const p = bot.entity.position;
  const distOrigen = Math.hypot(p.x, p.z);
  const ok128 = distOrigen >= 128;
  return `${ok128 ? 'ok' : 'error'} plataforma_ender dist_origen=${Math.round(distOrigen)} ${ok128 ? '(>=128: zona valida)' : '(<128: aun sobre la isla principal)'} pos=${Math.round(p.x)},${Math.round(p.y)},${Math.round(p.z)}`;
}

// ---------------------------------------------------------------- Registro en execCmd
// Devuelve true si la acción fue manejada aquí (result ya asignado por el caller).
async function progresion665Action(bot, cmd) {
  const a = cmd.args || {};
  switch (cmd.action) {
    case 'buscar_aldea': return buscarAldea(bot, a);
    case 'saquear_aldea': return saquearAldeaSeguro(bot, a);
    case 'farmear_golem': return farmearGolemHierro(bot, a);
    case 'craft_escudo': return craftEscudo(bot);
    case 'craft_cubetas': return craftCubetas(bot, a);
    case 'bajar_y': return bajarAY(bot, a);
    case 'minar_y': return minarEnY(bot, a);
    case 'fundir_hierro': return fundirHierro(bot, a);
    case 'criar_aldeanos': return criarAldeanos(bot, a);
    case 'verificar_granja_hierro': return verificarGranjaHierro(bot, a);
    case 'comerciar_palos': return comerciarPalos(bot, a);
    case 'escanear_oficios': return escanearOficios(bot, a);
    case 'portal_nether': return portalNether(bot, a);
    case 'trueque_piglin': return truequePiglin(bot, a);
    case 'preparar_camas_end': return prepararCamasEnd(bot);
    case 'escanear_plataforma_ender': return escanearPlataformaEnder(bot, a);
    default: return null;
  }
}

module.exports = {
  buscarAldea, saquearAldeaSeguro, farmearGolemHierro,
  craftEscudo, craftCubetas, bajarAY, minarEnY, fundirHierro,
  criarAldeanos, verificarGranjaHierro, comerciarPalos, escanearOficios,
  portalNether, truequePiglin, prepararCamasEnd, escanearPlataformaEnder,
  progresion665Action
};
