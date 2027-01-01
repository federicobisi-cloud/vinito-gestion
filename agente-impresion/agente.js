// Agente de impresión de la caja Vinito.
// Corre en la PC principal de cada local: cada pocos segundos le pregunta al sistema si hay algo para imprimir
// y lo manda a la comandera que corresponde.
//   SECTOR 1 (barra)  → comandera de la PC principal, por USB (impresora de Windows compartida)
//   SECTOR 2 (cocina) → comandera de cocina, por la red (IP de la impresora, puerto 9100)
// Uso:  node agente.js            (queda corriendo)
//       node agente.js prueba     (imprime un ticket de prueba en cada comandera y termina)
// No necesita instalar nada más que Node.js 18 o superior.

const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { execFile } = require('child_process');

const CONFIG_PATH = path.join(__dirname, 'config.json');
if (!fs.existsSync(CONFIG_PATH)) {
  console.error('Falta config.json: copiá config.ejemplo.json como config.json y completalo.');
  process.exit(1);
}
const CFG = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
const ANCHO = CFG.ancho || 48; // TM-T20 de 80 mm: 48 caracteres por línea
const SERVIDOR = String(CFG.servidor || '').replace(/\/+$/, '');

const log = (...a) => console.log(new Date().toLocaleTimeString('es-AR'), ...a);

// ---------- ESC/POS ----------
const ESC = 0x1b, GS = 0x1d;
// página de códigos PC850 para que salgan tildes y eñes
const CP850 = { 'á': 0xa0, 'é': 0x82, 'í': 0xa1, 'ó': 0xa2, 'ú': 0xa3, 'ñ': 0xa4, 'Ñ': 0xa5, 'ü': 0x81, 'Ü': 0x9a,
  'Á': 0xb5, 'É': 0x90, 'Í': 0xd6, 'Ó': 0xe0, 'Ú': 0xe9, '¿': 0xa8, '¡': 0xad, '°': 0xf8, '·': 0xfa, '×': 0x9e, 'º': 0xa7, 'ª': 0xa6 };
function texto(s) {
  const out = [];
  for (const ch of String(s == null ? '' : s)) {
    const c = ch.codePointAt(0);
    if (c < 128) out.push(c);
    else if (CP850[ch] != null) out.push(CP850[ch]);
    else if (ch === '—' || ch === '–' || ch === '−') out.push(0x2d);
    else if (ch === '→') out.push(0x3e);
    else out.push(0x3f);
  }
  return Buffer.from(out);
}
class Ticket {
  constructor() { this.partes = [Buffer.from([ESC, 0x40, ESC, 0x74, 2])]; } // reset + PC850
  raw(...b) { this.partes.push(Buffer.from(b)); return this; }
  linea(s = '') { this.partes.push(texto(s), Buffer.from([0x0a])); return this; }
  centro(on) { return this.raw(ESC, 0x61, on ? 1 : 0); }
  negrita(on) { return this.raw(ESC, 0x45, on ? 1 : 0); }
  grande(on) { return this.raw(GS, 0x21, on ? 0x11 : 0x00); } // doble alto y ancho
  alto(on) { return this.raw(GS, 0x21, on ? 0x01 : 0x00); } // doble alto
  sep() { return this.linea('-'.repeat(ANCHO)); }
  dos(izq, der, ancho = ANCHO) { // texto a la izquierda e importe a la derecha
    izq = String(izq); der = String(der);
    const lugar = ancho - der.length - 1;
    const partes = partir(izq, lugar);
    partes.forEach((p, i) => this.linea(i === partes.length - 1 ? p.padEnd(lugar) + ' ' + der : p));
    return this;
  }
  envuelto(s, sangria = '') { partir(String(s), ANCHO - sangria.length).forEach((p) => this.linea(sangria + p)); return this; }
  cortar() { return this.raw(0x0a, 0x0a, 0x0a, GS, 0x56, 0x42, 0x00); } // avanza y corta
  // chicharra de la comandera (ESC B n t: n pitidos de t × 50 ms). Las que no tienen chicharra lo ignoran
  sonar(veces = 3, largo = 3) { return this.raw(ESC, 0x42, veces, largo); }
  // código QR (modelo 2) para la factura electrónica
  qr(datos, tam = 5) {
    const d = Buffer.from(String(datos), 'ascii'), n = d.length + 3;
    return this.raw(GS, 0x28, 0x6b, 4, 0, 0x31, 0x41, 0x32, 0x00) // modelo 2
      .raw(GS, 0x28, 0x6b, 3, 0, 0x31, 0x43, tam) // tamaño del módulo
      .raw(GS, 0x28, 0x6b, 3, 0, 0x31, 0x45, 0x31) // corrección de errores M
      .raw(GS, 0x28, 0x6b, n & 0xff, n >> 8, 0x31, 0x50, 0x30, ...d) // guarda los datos
      .raw(GS, 0x28, 0x6b, 3, 0, 0x31, 0x51, 0x30); // imprime
  }
  buffer() { return Buffer.concat(this.partes); }
}
function partir(s, ancho) {
  const palabras = s.split(/\s+/).filter(Boolean), out = [];
  let cur = '';
  for (let w of palabras) {
    while (w.length > ancho) { if (cur) { out.push(cur); cur = ''; } out.push(w.slice(0, ancho)); w = w.slice(ancho); }
    if (!cur) cur = w; else if ((cur + ' ' + w).length <= ancho) cur += ' ' + w; else { out.push(cur); cur = w; }
  }
  if (cur || !out.length) out.push(cur);
  return out;
}
const plata = (n) => (n < 0 ? '-' : '') + '$ ' + Math.abs(Math.round(Number(n) || 0)).toLocaleString('es-AR');
const hora = (iso) => { const d = iso ? new Date(iso) : new Date(); return d.toLocaleDateString('es-AR') + ' ' + d.toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit' }); };

// ---------- armado de cada tipo de ticket ----------
function armar(item) {
  const c = item.contenido || {};
  const t = new Ticket();
  const tipo = c.tipo || 'comanda';
  if (tipo === 'comanda') {
    t.centro(true).negrita(true).linea(item.destino === 'cocina' ? 'SECTOR 2 · COCINA' : 'SECTOR 1').negrita(false);
    t.grande(true).linea(c.mesa || '').grande(false);
    t.linea(`Comanda #${c.comanda || ''} · ${hora(c.hora)}`).linea('Mozo: ' + (c.mozo || '')).centro(false).sep();
    for (const l of c.lineas || []) {
      t.alto(true).negrita(true);
      partir(`${l.cantidad} x ${l.nombre}`, ANCHO).forEach((p) => t.linea(p));
      t.alto(false).negrita(false);
      if (l.nota) t.negrita(true).envuelto('>> ' + l.nota, '   ').negrita(false);
    }
    t.sep();
  } else if (tipo === 'precuenta' || tipo === 'cierre_mesa') {
    t.centro(true).negrita(true).grande(true).linea('VINITO').grande(false);
    t.linea(tipo === 'precuenta' ? 'PRECUENTA' : 'CIERRE DE MESA').negrita(false);
    t.linea(`${c.mesa || ''} · Comanda #${c.comanda || ''}`).linea(hora(c.hora));
    if (c.mozo) t.linea('Mozo: ' + c.mozo);
    t.centro(false).sep();
    for (const l of c.lineas || []) t.dos(`${l.cantidad} x ${l.nombre}`, plata(l.importe));
    t.sep();
    const d = c.descuentos || {};
    if (d.vinos) t.dos(`Descuento vinos ${d.vinos}%`, plata(-c.desc_vinos_monto));
    if (d.resto) t.dos(`Descuento platos ${d.resto}%`, plata(-c.desc_resto_monto));
    if (d.total) t.dos(`Descuento al total ${d.total}%`, plata(-c.desc_total_monto));
    if (c.servicio) t.dos(`Servicio de mesa ${c.cubiertos} x ${plata(c.servicio_unit)}`, plata(c.servicio));
    t.negrita(true).alto(true).dos('TOTAL', plata(c.total)).alto(false).negrita(false);
    if (c.cubiertos) t.linea(`Cubiertos: ${c.cubiertos}`);
    if (tipo === 'cierre_mesa') {
      t.sep();
      for (const p of c.pagos || []) t.dos(p.medio, plata(p.monto));
      t.linea('Cobró: ' + (c.usuario || ''));
    } else t.centro(true).linea('No válido como factura').centro(false);
  } else if (tipo === 'factura') {
    const e = c.emisor || {}, r = c.receptor || {};
    const nro = String(c.pto_vta || 0).padStart(5, '0') + '-' + String(c.numero || 0).padStart(8, '0');
    const f = String(c.fecha || ''), fecha = f.length === 8 ? `${f.slice(6, 8)}/${f.slice(4, 6)}/${f.slice(0, 4)}` : f;
    const vto = String(c.cae_vto || ''), fvto = vto.length === 8 ? `${vto.slice(6, 8)}/${vto.slice(4, 6)}/${vto.slice(0, 4)}` : vto;
    t.centro(true);
    if (c.prueba) t.negrita(true).linea('*** PRUEBA · SIN VALIDEZ FISCAL ***').negrita(false);
    t.negrita(true).grande(true).linea(e.fantasia || 'VINITO').grande(false).linea(e.razon_social || '').negrita(false);
    if (e.domicilio) t.envuelto(e.domicilio);
    const cuit = String(e.cuit || '').replace(/\D/g, ''), cuitF = cuit.length === 11 ? `${cuit.slice(0, 2)}-${cuit.slice(2, 10)}-${cuit.slice(10)}` : cuit;
    t.linea('CUIT ' + cuitF + (e.iibb ? ' · IIBB ' + e.iibb : ''));
    if (e.inicio) t.linea('Inicio de actividades: ' + e.inicio);
    t.linea(e.condicion || 'IVA Responsable Inscripto').sep();
    t.negrita(true).grande(true).linea('FACTURA ' + (c.letra || '')).grande(false).linea('Cód. ' + (c.codigo || '')).negrita(false);
    t.linea('Nº ' + nro).linea('Fecha: ' + fecha).centro(false).sep();
    if (r.cf && !r.doc) t.negrita(true).linea('A CONSUMIDOR FINAL').negrita(false);
    else {
      if (r.nombre) t.envuelto(r.nombre);
      if (r.doc) t.linea(r.doc);
      t.linea(r.condicion || '');
    }
    t.linea(`${c.mesa || ''} · Comanda #${c.comanda || ''}`).sep();
    for (const l of c.lineas || []) t.dos(`${l.cantidad} x ${l.nombre}`, plata(l.importe));
    const d = c.descuentos || {};
    if (d.vinos) t.dos(`Descuento vinos ${d.vinos}%`, plata(-c.desc_vinos_monto));
    if (d.resto) t.dos(`Descuento platos ${d.resto}%`, plata(-c.desc_resto_monto));
    if (d.total) t.dos(`Descuento al total ${d.total}%`, plata(-c.desc_total_monto));
    if (c.servicio) t.dos(`Servicio de mesa ${c.cubiertos} x ${plata(c.servicio_unit)}`, plata(c.servicio));
    t.sep();
    const p2 = (n) => '$ ' + Number(n || 0).toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    if (c.letra === 'A') { t.dos('Neto gravado', p2(c.neto)); t.dos('IVA 21%', p2(c.iva)); }
    t.negrita(true).alto(true).dos('TOTAL', p2(c.total)).alto(false).negrita(false);
    if (c.letra !== 'A') { t.linea('Régimen de Transparencia Fiscal al').linea('Consumidor (Ley 27.743)'); t.dos('IVA contenido', p2(c.iva)); }
    t.sep().dos('CAE', String(c.cae || '')).dos('Vto. CAE', fvto);
    if (c.qr) t.centro(true).linea('').qr(c.qr).linea('').linea('Comprobante autorizado por ARCA').centro(false);
  } else if (tipo === 'operacion') {
    t.centro(true).negrita(true).linea('OPERACIÓN DE CAJA').negrita(false).linea(hora(c.hora)).centro(false).sep();
    t.negrita(true).linea(c.operacion || '').negrita(false);
    if (c.detalle) t.envuelto(c.detalle);
    t.linea('Medio: ' + (c.medio || ''));
    t.alto(true).negrita(true).dos(c.signo < 0 ? 'SALE DE CAJA' : 'ENTRA A CAJA', plata(c.monto)).negrita(false).alto(false);
    t.linea(`Turno #${c.turno || ''} · ${c.usuario || ''}`);
    if (c.destinatario) t.linea('').linea('').linea('Recibí conforme: ___________________').linea('Aclaración: ' + c.destinatario);
    else t.linea('').linea('').linea('Firma: ______________________________');
  } else if (tipo === 'prueba') {
    t.centro(true).negrita(true).grande(true).linea('PRUEBA').grande(false).negrita(false);
    t.linea(item.destino === 'cocina' ? 'SECTOR 2 · COCINA' : 'SECTOR 1 · PRINCIPAL').linea(hora()).linea('Tildes: áéíóú ñ Ñ ¿¡').centro(false);
  } else {
    t.linea(JSON.stringify(c).slice(0, 400));
  }
  // la comandera de cocina (Sector 2) suena al imprimir, como con el sistema anterior. Se apaga con "sonido": false en config.json
  if (suena(item.destino)) t.sonar();
  return t.cortar().buffer();
}
function suena(destino) {
  const imp = (CFG.impresoras || {})[destino] || {};
  return imp.sonido != null ? !!imp.sonido : destino === 'cocina';
}

// ---------- salida a la impresora ----------
function aRed(imp, buf) {
  return new Promise((resolve, reject) => {
    const s = net.createConnection({ host: imp.ip, port: imp.puerto || 9100 });
    s.setTimeout(8000);
    s.on('connect', () => s.end(buf));
    s.on('close', (err) => (err ? null : resolve()));
    s.on('timeout', () => { s.destroy(); reject(new Error('la impresora no responde en ' + imp.ip)); });
    s.on('error', reject);
  });
}
function aWindows(imp, buf) {
  // copia los bytes tal cual a la impresora compartida (como "copy /b archivo \\localhost\COMANDERA")
  return new Promise((resolve, reject) => {
    const tmp = path.join(os.tmpdir(), `vinito-ticket-${Date.now()}-${Math.random().toString(36).slice(2)}.bin`);
    fs.writeFileSync(tmp, buf);
    const destino = `\\\\${imp.equipo || 'localhost'}\\${imp.nombre_compartido}`;
    execFile('cmd', ['/c', 'copy', '/b', tmp, destino], { windowsHide: true }, (err, stdout) => {
      fs.unlink(tmp, () => {});
      if (err || !/1 file|1 archivo/i.test(String(stdout))) reject(new Error('no se pudo imprimir en ' + destino + ' ' + (stdout || err || '').toString().trim()));
      else resolve();
    });
  });
}
function aArchivo(imp, buf) { fs.appendFileSync(imp.ruta, buf); return Promise.resolve(); } // para pruebas
function imprimir(destino, buf) {
  const imp = (CFG.impresoras || {})[destino];
  if (!imp) return Promise.reject(new Error('no hay impresora configurada para ' + destino));
  if (imp.tipo === 'red') return aRed(imp, buf);
  if (imp.tipo === 'windows') return aWindows(imp, buf);
  if (imp.tipo === 'archivo') return aArchivo(imp, buf);
  return Promise.reject(new Error('tipo de impresora desconocido: ' + imp.tipo));
}

// ---------- ciclo ----------
async function api(ruta, opts = {}) {
  const r = await fetch(SERVIDOR + ruta, { ...opts, headers: { 'x-caja-token': CFG.token, 'Content-Type': 'application/json' } });
  if (!r.ok) throw new Error(`el servidor respondió ${r.status}`);
  return r.json();
}
let ocupado = false, ultimoError = '';
async function ciclo() {
  if (ocupado) return;
  ocupado = true;
  try {
    const { comandas } = await api('/api/caja/impresion/pendientes?local=' + encodeURIComponent(CFG.local));
    const trabadas = new Set(); // una comandera que falla no frena a la otra
    for (const item of comandas) {
      if (trabadas.has(item.destino)) continue;
      try {
        await imprimir(item.destino, armar(item));
        await api(`/api/caja/impresion/${item.id}/impresa`, { method: 'POST', body: '{}' });
        log(`impreso #${item.id} · ${item.destino === 'cocina' ? 'Sector 2' : 'Sector 1'} · ${(item.contenido || {}).tipo || 'comanda'} ${(item.contenido || {}).mesa || ''}`);
      } catch (e) {
        log(`ERROR imprimiendo #${item.id} (${item.destino}): ${e.message} · se reintenta`);
        trabadas.add(item.destino); // en esa comandera respeta el orden: no imprime lo siguiente hasta que salga este
      }
    }
    ultimoError = '';
  } catch (e) {
    if (e.message !== ultimoError) log('ERROR hablando con el sistema: ' + e.message);
    ultimoError = e.message;
  } finally { ocupado = false; }
}

if (process.argv[2] === 'prueba') {
  (async () => {
    for (const destino of Object.keys(CFG.impresoras || {})) {
      try { await imprimir(destino, armar({ destino, contenido: { tipo: 'prueba' } })); log('prueba impresa en', destino); }
      catch (e) { log('ERROR en', destino + ':', e.message); }
    }
  })();
} else {
  if (!SERVIDOR || !CFG.token || !CFG.local) { console.error('Completá servidor, token y local en config.json'); process.exit(1); }
  log(`Agente de impresión Vinito ${CFG.local} · consultando cada ${CFG.intervalo_segundos || 3} s`);
  ciclo();
  setInterval(ciclo, (CFG.intervalo_segundos || 3) * 1000);
}
