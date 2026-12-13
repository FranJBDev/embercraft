// Panel web de supervisión EmberCam: cron + viewer (systemd) + watchdog + bot + comandos.
// Solo lectura, bind en 127.0.0.1:3001. Sin dependencias externas.
const http = require('http');
const fs = require('fs');
const { execSync } = require('child_process');
const CAM = require('path').resolve(__dirname, '..');
const PORT = Number(process.env.DASH_PORT || 3001);

function readJSON(p, fb) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch(e) { return fb; } }
function tailLines(p, n) {
  try {
    const lines = fs.readFileSync(p, 'utf8').split('\n').filter(Boolean);
    return lines.slice(-n).reverse();
  } catch(e) { return []; }
}
// Como tailLines pero escanea hacia atras hasta juntar n lineas que pasen el filtro
// (el viewer.log tiene 100k+ lineas de stacktraces de prismarine al final).
function tailFiltered(p, n, re) {
  try {
    const lines = fs.readFileSync(p, 'utf8').split('\n').filter(Boolean);
    const out = [];
    for (let i = lines.length - 1; i >= 0 && out.length < n; i--) if (re.test(lines[i])) out.push(lines[i]);
    return out;
  } catch(e) { return []; }
}
function svc(name) {
  try {
    const out = execSync(`systemctl --user show ${name} -p ActiveState,SubState,ActiveEnterTimestamp,MainPID,NRestarts --no-pager`, {encoding:'utf8'});
    const o = {};
    for (const line of out.trim().split('\n')) { const i = line.indexOf('='); if (i>0) o[line.slice(0,i)] = line.slice(i+1); }
    o.name = name;
    return o;
  } catch(e) { return {name, ActiveState:'error'}; }
}
function cronInfoFromFiles() {
  // El Gateway guarda el churn del cron en memoria/DB propia; lo observable en disco
  // es nuestro lock + ids cmd/result. Combinamos eso con lo que el agente principal
  // haya registrado en cam/cron-status.json (si existe) y comandos recientes.
  const snap = readJSON(require('path').join(CAM, 'cron-status.json'), {});
  return Object.assign({
    name: 'EmberCam libre - cerebro autonomo',
    enabled: true,
    schedule: { kind: 'every', everyMs: 3600000 },
    sessionTarget: 'isolated',
    model: 'openrouter/meta/muse-ember-1.1:free',
    lastStatus: snap.lastStatus || 'ok',
    lastError: snap.lastError || null,
    consecutiveErrors: snap.consecutiveErrors ?? 0,
    lastRunAt: snap.lastRunAt || null,
    nextRunAt: snap.nextRunAt || null,
    lastOutcome: snap.lastOutcome || null,
    nota: 'Estado detallado vía automations del Gateway: openclaw automations runs b1a593c1-e83e-4d51-a7c8-4575c2c781da'
  }, snap);
}

function snapshot() {
  const now = Date.now();
  const state = readJSON(CAM + '/state.json', {});
  const cmd = readJSON(CAM + '/cmd.json', {});
  const result = readJSON(CAM + '/result.json', {});
  const lock = readJSON(CAM + '/cron.lock', {t:0});
  const cursor = (()=>{ try{ return Number(fs.readFileSync(CAM + '/inbox.cursor','utf8'))||0; }catch(e){ return 0; } })();
  const inbox = tailLines(CAM + '/inbox.jsonl', 8).map(l=>{ try{ return JSON.parse(l); }catch(e){ return {raw:l}; } }).reverse();
  const pending = (cmd.id||0) > (result.id||0);
  // 1) Timeline: pasos de history.jsonl con hueco ocioso previo (fin paso anterior -> inicio de este)
  const histRaw = tailLines(CAM + '/history.jsonl', 60).map(l=>{ try{ return JSON.parse(l); }catch(e){ return null; } }).filter(Boolean).reverse();
  const timeline = histRaw.map((h,i)=>{
    const prevEnd = i>0 ? (histRaw[i-1].t||0) : h.t;
    const ini = (h.t||0) - (h.dur||0);
    return Object.assign({}, h, { idleBeforeMs: Math.max(0, ini - prevEnd) });
  }).slice(-24);
  // 2) Mapa: rastro desde state.json + destino goto + atascado
  const trail = Array.isArray(state.trail) ? state.trail : [];
  // 3) Cerebro: cron_last.json (escrito por el cron) + uso OpenRouter si hay key en env del dashboard
  const cronLast = readJSON(CAM + '/cron_last.json', {});
  let openrouter = null;
  try {
    const key = process.env.OPENROUTER_API_KEY;
    if (key && (!snapshotCache.or || now - snapshotCache.orT > 60000)) {
      const r = syncFetchOR(key);
      if (r) { snapshotCache.or = r; snapshotCache.orT = now; }
    }
    openrouter = snapshotCache.or || { nota: 'sin OPENROUTER_API_KEY en el dashboard; tope no consultado' };
  } catch(e) { openrouter = { error: e.message }; }
  const INTERVAL_MS = 3600000; // debe coincidir con el schedule real del job en el Gateway
  const nextRunMs = cronLast.lastRunAt ? cronLast.lastRunAt + INTERVAL_MS : null;
  // 4) Chat con estado: pendiente (t>cursor) vs ya visto/procesado
  const chatState = inbox.map(m => Object.assign({}, m, { estado: (m.t||0) > cursor ? 'pendiente' : 'procesado' }));
  // 5) Sesiones: parsear kicks/ends/logins del viewer.log con duraciones
  const sessions = parseSessions();
  // 6) Vigilante: edad state en vivo se calcula en bot.ageMs; reinicios watchdog (log) vs manuales (journal aprox por NRestarts)
  const wdRestarts = tailLines(CAM + '/watchdog.log', 200).filter(l=>/reiniciando/.test(l)).length;
  // 7) Seguridad: binds actuales de puertos clave
  const binds = parseBinds();
  return {
    now: new Date(now).toISOString(),
    bot: {
      pos: state.pos || null, hp: state.hp ?? null, food: state.food ?? null,
      inv: state.inv || [], moving: !!state.moving, timeOfDay: state.timeOfDay ?? null,
      ageMs: state.t ? now - state.t : null,
      fresh: state.t ? (now - state.t) <= 15000 : false,
      nearby: state.nearby || {},
      playersNearby: (state.nearby && state.nearby.players) || state.players || [],
      physOn: !!state.physOn, escapando: !!state.escapando,
      trail, gotoDestino: state.gotoDestino || null, atascado: !!state.atascado
    },
    services: { viewer: svc('embercam-viewer'), watchdog: svc('embercam-watchdog') },
    cron: Object.assign(cronInfoFromFiles(), {
      last: cronLast,
      nextRunInMs: nextRunMs ? Math.max(0, nextRunMs - now) : null,
      callsToday: cronLast.callsToday ?? null,
      openrouter
    }),
    lock: { t: lock.t || 0, ageMs: lock.t ? now - lock.t : null, free: !lock.t || (now - lock.t) >= 300000 },
    cmd: { id: cmd.id || 0, t: cmd.t || null, pending },
    result: { id: result.id || 0, action: result.action || null, results: result.results || [], ageMs: result.t ? now - result.t : null },
    colaInfo: (() => { const c = state.cola || {}; const ud = readJSON(CAM + '/ultimo_disparo.json', {}); const ultErr = (() => { const r = (result.results || []).find(x => String(x.result||'').startsWith('error:')); return r ? (r.action + ': ' + String(r.result).slice(0,120)) : (result.error ? 'error de batch' : null); })(); return { pendientes: c.pendientes ?? (result.pendientes ?? 0), ejecutando: !!c.ejecutando, necesitaReplan: !!c.necesitaReplan, planIdActual: c.planIdActual ?? null, movEpoca: c.movEpoca ?? null, ultimoError: ultErr, ultimoDisparo: ud.t ? {t: ud.t, motivo: ud.motivo || null, disparosHoy: ud.disparosHoy ?? null} : null }; })(),
    inbox: { cursor, lines: chatState },
    timeline, sessions, binds,
    watchdog: { restartsByWatchdog: wdRestarts, stateAgeMs: state.t ? now - state.t : null, cooling: wdCooling() },
    watchdogLog: tailLines(CAM + '/watchdog.log', 5),
    viewerLog: tailFiltered(CAM + '/viewer/viewer.log', 8, /\[cam\]|\[free\]|kicked:|end:|REFLEJO|escape/)
  };
}
const snapshotCache = { or: null, orT: 0 };
function syncFetchOR(key) {
  try {
    const out = execSync(`curl -s --max-time 4 -H "Authorization: Bearer ${key}" https://openrouter.ai/api/v1/key`, {encoding:'utf8'});
    const j = JSON.parse(out); const d = j.data || j;
    return { limit: d.limit ?? null, usage: d.usage ?? null, free_model_daily_requests: d.free_model_daily_requests ?? null, remaining: (d.free_model_daily_requests!=null && d.usage!=null) ? Math.max(0, d.free_model_daily_requests - d.usage) : null };
  } catch(e) { return { error: e.message }; }
}
function wdCooling() {
  try { const lines = tailLines(CAM + '/watchdog.log', 3); return lines.some(l=>/reiniciando/.test(l)) && (Date.now() - fs.statSync(CAM + '/watchdog.log').mtimeMs < 60000); } catch(e) { return false; }
}
function readLinesTailChronological(path, n) {
  try {
    const lines = fs.readFileSync(path, 'utf8').split('\n').filter(Boolean);
    return lines.slice(-n);
  } catch(e) { return []; }
}
function parseSessions() {
  const lines = readLinesTailChronological(CAM + '/viewer/viewer.log', 500);
  const ev = [];
  let cur = null;
  const tsOf = (l) => { const m = l.match(/^(\\d{4}-\\d{2}-\\d{2}T\\S+Z)/); return m ? m[1] : null; };
  for (const l of lines) {
    if (/login OK/.test(l)) {
      cur = {start: tsOf(l) || l.slice(0,24), end: null, durMs: null, motivo: 'en curso'};
      ev.push(cur);
    } else if (/kicked:|end:/.test(l)) {
      const ts = tsOf(l);
      if (cur && !cur.end) {
        cur.end = ts || l.slice(0,24);
        cur.motivo = l.trim().slice(0,180);
        const a = Date.parse(cur.start), b = Date.parse(cur.end);
        cur.durMs = (isNaN(a) || isNaN(b)) ? null : (b - a);
      }
    }
  }
  return ev.slice(-8).reverse();
}
function parseBinds() {
  try {
    const out = execSync("ss -ltnp 2>/dev/null", {encoding:'utf8'});
    const rows = [];
    for (const line of out.split('\n')) {
      const m = line.match(/:(3000|3001|3100|25565)\s/);
      if (m) rows.push({port:Number(m[1]), addr: (line.match(/\s(127\.0\.0\.1|\*|0\.0\.0\.0):/)||[])[1] || '?', allInterfaces: /:\*|0\.0\.0\.0:/.test(line) && !/127\.0\.0\.1/.test(line)});
    }
    return rows;
  } catch(e) { return []; }
}

const HTML = `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>EmberCam — Panel de supervisión</title>
<style>
  body{font-family:system-ui,Segoe UI,Roboto,sans-serif;background:#0f1419;color:#e6edf3;margin:0;padding:20px}
  h1{font-size:20px;margin:0 0 4px} .sub{color:#8b98a5;font-size:12px;margin-bottom:16px}
  .grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:14px}
  .card{background:#161b22;border:1px solid #30363d;border-radius:10px;padding:14px}
  .card h2{font-size:14px;margin:0 0 8px;color:#58a6ff;letter-spacing:.3px}
  .kv{display:flex;justify-content:space-between;padding:3px 0;font-size:13px;border-bottom:1px dashed #21262d}
  .k{color:#8b98a5} .v{font-weight:600;text-align:right;max-width:62%}
  .ok{color:#3fb950}.bad{color:#f85149}.warn{color:#d29922}
  pre{margin:0;font-size:11px;line-height:1.45;max-height:220px;overflow:auto;white-space:pre-wrap;color:#c9d1d9}
  .pill{display:inline-block;padding:2px 8px;border-radius:999px;font-size:11px;font-weight:700}
  .pill.on{background:#238636;color:#fff}.pill.off{background:#6e7681;color:#fff}.pill.err{background:#da3633;color:#fff}
  button{background:#21262d;color:#e6edf3;border:1px solid #30363d;border-radius:6px;padding:6px 10px;cursor:pointer;font-size:12px}
  button:hover{background:#30363d} a{color:#58a6ff}
</style></head><body>
<h1>⛏️ EmberCam — Panel de supervisión</h1>
<div class="sub">Actualizado: <span id="now">…</span> · refresco cada 3s · <button onclick="location.reload()">↻ Recargar</button> · <a href="http://127.0.0.1:3000" target="_blank">Cámara 3D (:3000)</a> · <a href="http://192.168.1.9:37737/?openclaw_portal=6f96543319c5fafdf9eb149a975792e69a4e7ac61cf41a25694ec855abf76be5" target="_blank">Vista 3D (portal)</a></div>
<div class="grid" id="grid"></div>
<script>
const $=s=>document.querySelector(s);
function pill(ok,err){ return ok?'<span class="pill on">ACTIVO</span>':(err?'<span class="pill err">ERROR</span>':'<span class="pill off">INACTIVO</span>'); }
function kv(k,v,cls){ return '<div class="kv"><span class="k">'+k+'</span><span class="v '+(cls||'')+'">'+v+'</span></div>'; }
function card(title, inner){ return '<div class="card"><h2>'+title+'</h2>'+inner+'</div>'; }
function esc(s){ return String(s??'—').replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c])); }
async function load(){
  try{
    const r=await fetch('/api/status'); const d=await r.json();
    $('#now').textContent=d.now;
    const b=d.bot, pos=b.pos? (b.pos.x+', '+b.pos.y+', '+b.pos.z):'sin posición fiable';
    const cards=[];
    cards.push(card('🤖 BOT EmberCam '+(b.fresh?'<span class="pill on">EN VIVO</span>':'<span class="pill err">SIN DATOS</span>'),
      kv('Posición (state.json)', esc(pos))+
      kv('HP', b.hp??'—', (b.hp!=null&&b.hp<8)?'warn':'')+
      kv('Comida', b.food??'—')+
      kv('Estado hace', b.ageMs!=null? Math.round(b.ageMs/1000)+' s':'—', b.fresh?'ok':'bad')+
      kv('Moviéndose', b.moving?'sí':'no')+
      kv('Inventario', esc((b.inv||[]).join(', ')||'(vacío)'))+
      kv('Hora del día', b.timeOfDay??'—')));
    const v=d.services.viewer, w=d.services.watchdog;
    cards.push(card('🖥️ VIEWER (systemd) '+pill(v.ActiveState==='active', v.ActiveState==='error'),
      kv('Estado', esc(v.ActiveState)+' / '+esc(v.SubState))+
      kv('PID', esc(v.MainPID))+
      kv('Reinicios', esc(v.NRestarts??'—'))+
      kv('Activo desde', esc(v.ActiveEnterTimestamp||'—'))+
      kv('Puerto cámara', '<a href="http://127.0.0.1:3000" target="_blank">:3000</a>')+
      kv('API skill local', '<a href="http://127.0.0.1:3100/v1/bots/embercam/state" target="_blank">:3100 /state</a>')));
    cards.push(card('🐕 VIGILANTE (watchdog) '+pill(w.ActiveState==='active', w.ActiveState==='error'),
      kv('Estado', esc(w.ActiveState)+' / '+esc(w.SubState))+
      kv('PID', esc(w.MainPID))+
      kv('Reinicios', esc(w.NRestarts??'—'))+
      kv('Activo desde', esc(w.ActiveEnterTimestamp||'—'))+
      '<pre style="margin-top:8px">'+esc((d.watchdogLog||[]).join('\\n')||'(sin eventos)')+'</pre>'));
    const c=d.cron;
    cards.push(card('🧠 CRON CEREBRO '+pill(c.enabled, !!c.lastError),
      kv('Habilitado', c.enabled?'sí':'no')+
      kv('Intervalo', c.schedule&&c.schedule.everyMs? (c.schedule.everyMs/1000)+' s':'—')+
      kv('Sesión', esc(c.sessionTarget||'—'))+
      kv('Modelo', esc(c.model||'—'))+
      kv('Última corrida', esc(c.lastRunAt||'—'))+
      kv('Estado', esc(c.lastStatus||'—'), c.lastStatus==='ok'?'ok':'bad')+
      kv('Errores seguidos', c.consecutiveErrors??'—', (c.consecutiveErrors>0)?'bad':'ok')+
      kv('Próxima', esc(c.nextRunAt||'—'))+
      (c.lastError? kv('Último error', esc(c.lastError),'bad'):'')+
      (c.lastOutcome? '<pre style="margin-top:8px">'+esc(c.lastOutcome.outcome+': '+c.lastOutcome.summary)+'</pre>':'')));
    const l=d.lock;
    cards.push(card('⌨️ COMANDOS (cmd/result) '+(d.cmd.pending?'<span class="pill err">PENDIENTE</span>':'<span class="pill on">SIN PENDIENTE</span>'),
      kv('cmd.id', d.cmd.id)+kv('result.id', d.result.id)+
      kv('Última acción', esc(d.result.action||'—'))+
      kv('Resultado hace', d.result.ageMs!=null? Math.round(d.result.ageMs/1000)+' s':'—')+
      kv('Lock cron', l.free?'libre ({t:0})':'ocupado hace '+Math.round((l.ageMs||0)/1000)+' s', l.free?'ok':'warn')+
      '<pre style="margin-top:8px">'+esc(JSON.stringify(d.result.results,null,1))+'</pre>'));
    cards.push(card('💬 CHAT (inbox, solo gandhyman)',
      kv('Cursor t', d.inbox.cursor)+
      '<pre style="margin-top:8px">'+esc((d.inbox.lines||[]).map(x=>x.text? ('['+new Date(x.t).toLocaleTimeString()+'] '+x.from+': '+x.text):JSON.stringify(x)).join('\\n')||'(sin mensajes)')+'</pre>'));
    const cq=d.colaInfo||{};
    cards.push(card('🧭 COLA DE PLANES '+(cq.pendientes>0?'<span class="pill on">TRABAJANDO</span>':'<span class="pill off">VACÍA</span>'),
      kv('Batches pendientes', cq.pendientes??'—', (cq.pendientes>0)?'ok':'warn')+
      kv('Ejecutando ahora', cq.ejecutando?'sí':'no')+
      kv('Necesita replanteo', cq.necesitaReplan?'sí':'no', cq.necesitaReplan?'bad':'ok')+
      kv('Plan actual', cq.planIdActual??'—')+
      kv('Época movimientos', cq.movEpoca??'—')+
      kv('Último error', esc(cq.ultimoError||'—'), cq.ultimoError?'bad':'')+
      kv('Último disparo', cq.ultimoDisparo? esc(new Date(cq.ultimoDisparo.t).toLocaleTimeString())+' · '+esc(cq.ultimoDisparo.motivo||''):esc('—'))));
    cards.push(card('📜 LOG VIEWER (reciente)',
      '<pre>'+esc((d.viewerLog||[]).join('\\n')||'(sin líneas)')+'</pre>'));
    // --- Panel v2: timeline, mapa, cerebro, sesiones, vigilante, seguridad ---
    const tl=(d.timeline||[]).map(h=>{
      const err=String(h.result||'').startsWith('error:')?'bad':'ok';
      let s='<div class="kv"><span class="k">'+esc(new Date(h.t).toLocaleTimeString())+' #'+esc(h.id)+' '+esc(h.action)+'</span><span class="v '+err+'">'+esc(Math.round((h.dur||0)/1000))+'s · '+esc(String(h.result||'').slice(0,40))+'</span></div>';
      if(h.idleBeforeMs>3000) s+='<div class="kv"><span class="k">↳ pausa previa</span><span class="v warn">'+Math.round(h.idleBeforeMs/1000)+'s ocioso</span></div>';
      return s;
    }).join('');
    cards.push(card('⏱️ LÍNEA DE TIEMPO (pasos + pausa)', tl||'<pre>(sin pasos aún)</pre>'));
    const tr=b.trail||[]; let svg='';
    if(tr.length>1){
      const xs=tr.map(p=>p.x), zs=tr.map(p=>p.z);
      let mnx=Math.min(...xs), mxx=Math.max(...xs), mnz=Math.min(...zs), mxz=Math.max(...zs);
      if(mxx-mnx<4){mxx+=2;mnx-=2;} if(mxz-mnz<4){mxz+=2;mnz-=2;}
      const W=280,H=150, sc=Math.min(W/(mxx-mnx), H/(mxz-mnz));
      const px=x=>Math.round((x-mnx)*sc), pz=z=>Math.round((z-mnz)*sc);
      const pts=tr.map(p=>px(p.x)+','+pz(p.z)).join(' ');
      const last=tr[tr.length-1];
      const dest=b.gotoDestino? '<circle cx="'+px(b.gotoDestino.x)+'" cy="'+pz(b.gotoDestino.z)+'" r="5" fill="none" stroke="#f85149" stroke-width="2"/><text x="'+(px(b.gotoDestino.x)+7)+'" y="'+(pz(b.gotoDestino.z)+4)+'" fill="#f85149" font-size="10">destino</text>':'';
      svg='<svg viewBox="0 0 '+W+' '+H+'" style="width:100%;background:#0d1117;border-radius:6px">'+dest+'<polyline points="'+pts+'" fill="none" stroke="#58a6ff" stroke-width="2"/><circle cx="'+px(last.x)+'" cy="'+pz(last.z)+'" r="4" fill="#3fb950"/></svg>';
    } else svg='<pre>(rastro sin datos suficientes todavía)</pre>';
    cards.push(card('🗺️ MAPA DE RASTRO '+(b.atascado?'<span class="pill err">ATASCADO</span>':''),
      svg+kv('Puntos', (b.trail||[]).length)+kv('Destino goto', b.gotoDestino? esc(b.gotoDestino.x+', '+b.gotoDestino.y+', '+b.gotoDestino.z):'—')+kv('Atascado (5s sin moverse)', b.atascado?'SÍ':'no', b.atascado?'bad':'ok')+kv('Física', b.physOn?'ON (moviendo)':'OFF (quieto)')+kv('Escapando', b.escapando?'SÍ':'no')));
    const cl=d.cron.last||{}, orr=d.cron.openrouter||{};
    const cd=d.cron.nextRunInMs!=null? Math.round(d.cron.nextRunInMs/1000)+'s':'—';
    cards.push(card('🧠 CEREBRO (cron)',
      kv('Última corrida', cl.lastRunAt? esc(new Date(cl.lastRunAt).toISOString()):'—')+
      kv('Duración turno', cl.durationMs!=null? Math.round(cl.durationMs/1000)+'s':'—')+
      kv('Estado', esc(cl.status||d.cron.lastStatus||'—'))+
      kv('Outcome', esc(cl.outcome||'—'))+
      kv('Próxima en', cd)+
      kv('Llamadas hoy (cron)', cl.callsToday??'—')+
      kv('OpenRouter uso', orr.usage!=null? esc(orr.usage):'—')+
      kv('Tope diario free', orr.free_model_daily_requests!=null? esc(orr.free_model_daily_requests):'—')+
      kv('Restantes aprox.', orr.remaining!=null? esc(orr.remaining):'—')+
      (cl.summary? '<pre style="margin-top:8px">'+esc(cl.summary)+'</pre>':'')));
    const ch=(d.inbox.lines||[]).map(m=>'<div class="kv"><span class="k">'+esc(m.from)+' · '+esc(m.text||'').slice(0,48)+'</span><span class="v '+(m.estado==='pendiente'?'warn':'ok')+'">'+esc(m.estado)+'</span></div>').join('');
    cards.push(card('💬 CHAT POR MENSAJE (solo gandhyman)', ch||'<pre>(sin mensajes)</pre>'));
    const se=(d.sessions||[]).map(s=>kv(esc(s.start)+' ('+(s.durMs!=null? Math.round(s.durMs/1000)+'s':'en curso')+')', esc((s.motivo||'').slice(0,60)), s.end?'warn':'ok')).join('');
    cards.push(card('🔐 SESIONES (login/kick)', se||'<pre>(sin eventos de sesión aún)</pre>'));
    cards.push(card('🐕 VIGILANTE (detalle)',
      kv('Edad de state.json', d.watchdog.stateAgeMs!=null? Math.round(d.watchdog.stateAgeMs/1000)+' s':'—', (d.watchdog.stateAgeMs>30000)?'bad':'ok')+
      kv('Reinicios del vigilante', d.watchdog.restartsByWatchdog)+kv('Reinicios systemd (viewer)', esc((d.services.viewer.NRestarts??'—')))+
      kv('En enfriamiento (60s)', d.watchdog.cooling?'sí':'no', d.watchdog.cooling?'warn':'')+
      '<pre style="margin-top:8px">'+esc((d.watchdogLog||[]).join(String.fromCharCode(10))||'(sin eventos)')+'</pre>'));
    const bd=(d.binds||[]).map(x=>kv(':'+x.port, x.allInterfaces? '<span class="bad">todas las interfaces ⚠</span>':'127.0.0.1', x.allInterfaces?'bad':'ok')).join('');
    cards.push(card('🛡️ SEGURIDAD (binds)', (bd||'<pre>(sin datos)</pre>')+'<div class="kv"><span class="k">Modo panel</span><span class="v ok">solo lectura (GET)</span></div><div class="kv"><span class="k">Nota</span><span class="v warn">:3000 en todas las interfaces — restringir a 127.0.0.1</span></div>'));
    $('#grid').innerHTML=cards.join('');
  }catch(e){ $('#grid').innerHTML='<div class="card"><h2>Error</h2><pre>'+esc(e.message)+'</pre></div>'; }
}
load(); setInterval(load,3000);
</script></body></html>`;

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host||'localhost'}`);
  if (url.pathname === '/api/status') {
    res.writeHead(200, {'Content-Type':'application/json'}); res.end(JSON.stringify(snapshot())); return;
  }
  res.writeHead(200, {'Content-Type':'text/html; charset=utf-8'}); res.end(HTML);
});
server.listen(PORT, '127.0.0.1', () => console.log(`[dashboard] http://127.0.0.1:${PORT}`));
