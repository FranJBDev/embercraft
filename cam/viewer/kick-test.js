'use strict'
// Prueba aislada del kick invalid_player_movement (Mineflayer 3.18 + Paper 1.16.5).
// No es el viewer: usa su propio usuario y no toca cmd.json, state.json ni plans.json.
//
// Uso (desde cam/viewer, con las dependencias instaladas):
//   node kick-test.js                  -> espera bloque sólido bajo los pies (2 s) y pies sobre la superficie antes de encender la física
//   node kick-test.js --sin-verificar  -> control: enciende la física 3 s después del spawn, como el viewer anterior
//
// Variables opcionales: MC_HOST (localhost), MC_PORT (25565), MC_USER (EmberCamTest), MC_VERSION (1.16.5)
//
// Qué mirar en el log (kick-log-*.jsonl):
//   - ¿hay "kicked" o "end" y a cuántos ms de "fisica_on"?
//   - en "paso": ¿pos, vel, yaw o onGround aparecen como NaN?
//   - ¿el bot cae (pos.y baja) mientras "suelo" es null? Eso indica chunk sin cargar.

const fs = require('fs')
const mineflayer = require('mineflayer')

const SIN_VERIFICAR = process.argv.includes('--sin-verificar')
const CFG = {
  host: process.env.MC_HOST || 'localhost',
  port: Number(process.env.MC_PORT || 25565),
  username: process.env.MC_USER || 'EmberCamTest',
  version: process.env.MC_VERSION || '1.16.5',
  auth: 'offline',
}
const ARCHIVO = `kick-log-${SIN_VERIFICAR ? 'control' : 'verificado'}-${Date.now()}.jsonl`
const PASO_VERIFICAR_MS = 200
const TIEMPO_SUELO_MS = 2000        // bloque sólido bajo los pies durante este tiempo seguido
const TIEMPO_MAX_ESPERA_MS = 30000  // si no se verifica el suelo en este tiempo, aborta
const TIEMPO_OBSERVAR_MS = 3000     // ventana con física encendida
const PASO_OBSERVAR_MS = 50

const inicio = Date.now()
const dormir = (ms) => new Promise((resolver) => setTimeout(resolver, ms))

function log(evento, datos = {}) {
  const linea = { t: Date.now() - inicio, evento, ...datos }
  console.log(JSON.stringify(linea))
  fs.appendFileSync(ARCHIVO, JSON.stringify(linea) + '\n')
}

// Redondea y deja NaN/Infinity como texto para que se vean en el log.
const r = (v) => {
  if (typeof v !== 'number') return v === undefined ? null : v
  return Number.isFinite(v) ? Math.round(v * 1000) / 1000 : String(v)
}

function foto(bot) {
  const e = bot.entity
  if (!e) return { sinEntidad: true }
  const p = e.position
  const v = e.velocity
  return {
    pos: [r(p.x), r(p.y), r(p.z)],
    vel: [r(v.x), r(v.y), r(v.z)],
    yaw: r(e.yaw),
    pitch: r(e.pitch),
    onGround: e.onGround,
    fisica: bot.physicsEnabled,
  }
}

// null = chunk sin cargar; {solido:false} = aire; {solido:true} = bloque sólido.
function bloqueBajoPies(bot) {
  const p = bot.entity.position
  const V = p.constructor
  const b = bot.blockAt(new V(Math.floor(p.x), Math.floor(p.y) - 1, Math.floor(p.z)))
  if (!b) return null
  return { nombre: b.name, solido: b.boundingBox === 'block' }
}

const posFinita = (bot) => {
  const p = bot.entity.position
  return Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.z)
}

let terminado = false
let kicked = null
let conectado = false
let fisicaActiva = false
let ticksLogueados = 0

function terminar(motivo) {
  if (terminado) return
  terminado = true
  log('fin', { motivo, kicked })
  try { bot.quit() } catch (_) { /* ya desconectado */ }
  setTimeout(() => process.exit(0), 500)
}

async function verificarSuelo() {
  const limite = Date.now() + TIEMPO_MAX_ESPERA_MS
  let seguidos = 0
  while (Date.now() < limite && !terminado) {
    const b = bloqueBajoPies(bot)
    // Con la física apagada, onGround queda fijo en false después de cada paquete
    // position del servidor, así que no se puede usar como condición. En su lugar:
    // bloque sólido bajo los pies y pies exactamente sobre la superficie (y entero).
    const p = bot.entity.position
    const sobreSuperficie = Math.abs(p.y - Math.round(p.y)) < 0.05
    const listo = Boolean(b && b.solido && sobreSuperficie && posFinita(bot))
    seguidos = listo ? seguidos + 1 : 0
    if (seguidos * PASO_VERIFICAR_MS >= TIEMPO_SUELO_MS) {
      log('suelo_ok', { ...foto(bot), suelo: b })
      return true
    }
    await dormir(PASO_VERIFICAR_MS)
  }
  log('suelo_no_verificado', { ...foto(bot), suelo: bloqueBajoPies(bot) })
  return false
}

function encender() {
  if (terminado) return
  bot.physicsEnabled = true
  fisicaActiva = true
  log('fisica_on', foto(bot))
  const t0 = Date.now()
  const timer = setInterval(() => {
    if (terminado) return clearInterval(timer)
    log('paso', { dt: Date.now() - t0, ...foto(bot), suelo: bloqueBajoPies(bot) })
    if (Date.now() - t0 >= TIEMPO_OBSERVAR_MS) {
      clearInterval(timer)
      terminar('observacion_completa')
    }
  }, PASO_OBSERVAR_MS)
}

process.on('uncaughtException', (err) => {
  log('excepcion', { mensaje: String(err && err.message || err) })
  process.exit(1)
})

const bot = mineflayer.createBot(CFG)
log('inicio', { modo: SIN_VERIFICAR ? 'control' : 'verificado', archivo: ARCHIVO, host: CFG.host, port: CFG.port, username: CFG.username, version: CFG.version })

// Si nunca entra al mundo, no dejes el proceso colgado.
const guardia = setTimeout(() => {
  if (!conectado) terminar('sin_spawn')
}, 60000)

// Trazas: de dónde sale la velocidad no finita. Estos listeners se registran
// después de los de Mineflayer, así que ven el estado ya actualizado.
// Vigila x, y, z de la velocidad. La primera vez que pase de finito a no finito,
// registra el stack de quien lo escribió.
function vigilarVelocidad () {
  const v = bot.entity.velocity
  for (const eje of ['x', 'y', 'z']) {
    let valor = v[eje]
    Object.defineProperty(v, eje, {
      configurable: true,
      enumerable: true,
      get: () => valor,
      set: (nuevo) => {
        if (!Number.isFinite(nuevo) && Number.isFinite(valor)) {
          log('velocidad_no_finita', {
            eje,
            valor: String(nuevo),
            stack: new Error().stack.split('\n').slice(2, 9).map((s) => s.trim()),
          })
        }
        valor = nuevo
      },
    })
  }
}

bot._client.once('login', () => {
  bot.physicsEnabled = false   // apagada desde el login, antes de cualquier tick
  log('login', foto(bot))
  vigilarVelocidad()
})
bot._client.on('position', () => log('position', foto(bot)))
bot._client.on('entity_velocity', (p) => log('entity_velocity', {
  entityId: p.entityId,
  propia: Boolean(bot.entity) && p.entityId === bot.entity.id,
  vx: r(p.velocityX), vy: r(p.velocityY), vz: r(p.velocityZ),
}))
bot._client.on('explosion', (p) => log('explosion', {
  motion: [r(p.playerMotionX), r(p.playerMotionY), r(p.playerMotionZ)],
}))
bot.on('physicsTick', () => {
  if (!fisicaActiva || ticksLogueados >= 5) return
  ticksLogueados += 1
  log('tick', foto(bot))
})
bot.on('forcedMove', () => log('forcedMove', foto(bot)))
bot.on('kicked', (razon, desdeServidor) => {
  kicked = String(razon)
  log('kicked', { razon: kicked, desdeServidor })
})
bot.on('end', (razon) => terminar(`end:${razon}`))
bot.on('error', (err) => log('error', { mensaje: String(err && err.message || err) }))

bot.once('spawn', async () => {
  conectado = true
  clearTimeout(guardia)
  // Estado de partida igual al del viewer: física apagada hasta confirmar suelo.
  bot.physicsEnabled = false
  log('spawn', foto(bot))

  if (SIN_VERIFICAR) {
    await dormir(3000)
  } else {
    const ok = await verificarSuelo()
    if (!ok) return terminar('suelo_no_verificado')
  }
  encender()
})
