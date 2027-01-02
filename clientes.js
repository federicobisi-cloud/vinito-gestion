// =====================================================================
// ---------- CLIENTES: base única de los que reservan en los dos locales ----------
// Cada 10 minutos lee las reservas de los sistemas de Wheelwright y Pichincha y las guarda acá.
//  · Una misma persona en los dos locales queda en una sola ficha: se reconoce por el teléfono
//    (sin importar cómo lo escribió) o por el mail si además coincide el nombre o el nacimiento.
//  · Visita = reserva de un día que ya pasó, no cancelada y sin "no asistió".
//    En Ajustes se puede pedir que cuenten solo las marcadas "asistió".
//  · El género se deduce del nombre y se puede corregir en la ficha; lo corregido no se pisa.
//  · Seguridad: gestión firma cada pedido con una clave que se crea sola y queda en su base;
//    los sistemas de reservas verifican la firma con la clave pública (/api/public/clientes-clave).
//    No hay contraseñas compartidas ni en el código (este repo es público).
// =====================================================================
const crypto = require('crypto');

const LOCALES = ['Wheelwright', 'Pichincha'];
const ORIGEN = {
  Wheelwright: process.env.CLIENTES_URL_WHEELWRIGHT || 'https://vinito-wheelwright-production.up.railway.app/api/clientes-reservas',
  Pichincha: process.env.CLIENTES_URL_PICHINCHA || 'https://vinitorosario.com/api/clientes-reservas',
};
const ESTADOS = ['confirmada', 'asistio', 'no_asistio', 'cancelada'];
const CONFIG_BASE = {
  recurrente: 2, frecuente: 4, vip: 8, soloMarcadas: false,
  mensaje: '¡Hola {nombre}! Somos Vinito 🍷 Este mes es tu cumpleaños y queremos festejarlo con vos. ¡Te esperamos!',
};

// ---------- normalización ----------
const sinAcentos = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
// "+54 9 341 555-1234", "0341 15 5551234" y "3415551234" son el mismo teléfono
function telClave(t) {
  let d = String(t || '').replace(/\D/g, '').replace(/^00/, '');
  if (d.length > 10 && d.startsWith('54')) d = d.slice(2);
  d = d.replace(/^0/, '');
  if (d.length === 11 && d.startsWith('9')) d = d.slice(1);
  if (d.length === 12) { // característica + 15 + número
    for (const n of [2, 3, 4]) if (d.substr(n, 2) === '15') { d = d.slice(0, n) + d.slice(n + 2); break; }
  }
  if (d.length === 9 && d.startsWith('15')) d = '341' + d.slice(2);
  if (d.length === 7) d = '341' + d;
  if (d.length < 8 || /^(\d)\1+$/.test(d)) return null;
  return d;
}
const mailClave = (m) => { const s = String(m || '').trim().toLowerCase(); return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) ? s : null; };
const hoyAR = () => new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 10);
function nacValido(f) {
  const s = String(f || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const d = new Date(s + 'T00:00:00Z');
  if (isNaN(d) || d.toISOString().slice(0, 10) !== s) return null;
  const anios = Number(hoyAR().slice(0, 4)) - Number(s.slice(0, 4));
  return anios >= 10 && anios <= 100 ? s : null; // fechas mal cargadas (ej. el año actual) no sirven
}

// ---------- género según el nombre ----------
const FEM = new Set(('abril ailen ayelen anabel araceli beatriz belen carmen caren karen consuelo dolores elizabeth ester esther evelyn evelin flor ines ingrid irene iris isabel jaqueline jacqueline jazmin yasmin jennifer judith leonor lourdes luz magali maite marisol maribel marlen mercedes merced milagros miriam myriam nair nicole noel noemi noor paz pilar raquel rocio rosario ruth salome sharon sol soledad solange vivian zoe zoey sofi vicky vale cami flopi caro juli lu meli marlene denise daiana yanel maricel mabel noeli aylen anahi lis elisabet guadalupe itati abigail').split(' '));
const MAS = new Set(('luca bautista garcia elias matias tobias jonas lucas nicolas tomas andres jesus juan jose carlos luis jorge martin miguel sebastian joaquin benjamin agustin gaston ezequiel emanuel manuel ariel hector oscar ruben daniel gabriel rafael samuel joel walter cristian christian kevin brian bryan ivan axel dylan damian adrian julian german hernan fabian esteban nahuel uriel angel alan cesar victor nestor omar edgar javier xavier raul felipe enrique jaime jorge vicente dante ulises noah simon valentin fermin ramon efrain ignacio nacho fede nico mati seba santi facu gonza guille leonel lionel misael maximiliano alexis denis ian erik eric david nelson wilson franco alexander bernabe jose noe roque guillermo').split(' '));
function inferirGenero(nombre) {
  const partes = sinAcentos(nombre).split(' ').filter((p) => p.length > 1);
  const n = partes[0];
  if (!n) return null;
  if (n === 'maria' && partes[1] === 'jose') return 'F';
  if (n === 'jose' && partes[1] === 'maria') return 'M';
  if (FEM.has(n)) return 'F';
  if (MAS.has(n)) return 'M';
  if (n.endsWith('a')) return 'F';
  if (n.endsWith('o')) return 'M';
  return null;
}

module.exports = function montarClientes(app, pool, { requireAdmin }) {
  // los datos de clientes no se abren si el admin sigue con la contraseña por defecto del código
  const claveSegura = !!process.env.ADMIN_PASSWORD && process.env.ADMIN_PASSWORD !== 'vinito2025';
  const permiso = (req, res, next) => requireAdmin(req, res, () => {
    if (!claveSegura) return res.status(403).json({ error: 'Por seguridad, antes de usar Clientes cambiá la contraseña del administrador (ADMIN_PASSWORD en Railway).' });
    res.set('Cache-Control', 'no-store');
    next();
  });
  const ruta = (fn) => async (req, res) => {
    try { await listo; await fn(req, res); } catch (e) { console.error('clientes:', e); res.status(500).json({ error: 'Error al procesar los datos de clientes' }); }
  };

  const listo = (async () => {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS clientes (
        id SERIAL PRIMARY KEY,
        nombre TEXT, telefono TEXT, email TEXT, nacimiento DATE,
        m_nombre TEXT, m_nacimiento DATE, m_genero TEXT,
        notas TEXT, no_contactar BOOLEAN DEFAULT false,
        created_at TIMESTAMPTZ DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS cliente_reservas (
        local TEXT NOT NULL, ref TEXT NOT NULL,
        cliente_id INTEGER NOT NULL REFERENCES clientes(id),
        fecha DATE NOT NULL, hora TEXT, personas INTEGER, estado TEXT NOT NULL,
        nombre TEXT, telefono TEXT, email TEXT, nacimiento DATE,
        rating INTEGER, comentario TEXT,
        PRIMARY KEY (local, ref)
      );
      CREATE INDEX IF NOT EXISTS idx_cliente_reservas_cliente ON cliente_reservas(cliente_id);
      CREATE TABLE IF NOT EXISTS cliente_saludos (
        cliente_id INTEGER NOT NULL REFERENCES clientes(id), anio INTEGER NOT NULL,
        fecha TIMESTAMPTZ DEFAULT now(), PRIMARY KEY (cliente_id, anio)
      );
      CREATE TABLE IF NOT EXISTS clientes_config (clave TEXT PRIMARY KEY, valor TEXT);
    `);
    const par = crypto.generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    await pool.query(`INSERT INTO clientes_config (clave, valor) VALUES ('firma', $1) ON CONFLICT (clave) DO NOTHING`, [JSON.stringify(par)]);
  })();
  listo.catch((e) => console.error('clientes (base):', e.message));

  const leer = async (k) => { const r = await pool.query('SELECT valor FROM clientes_config WHERE clave=$1', [k]); return r.rows[0] ? JSON.parse(r.rows[0].valor) : null; };
  const guardar = (k, v) => pool.query('INSERT INTO clientes_config (clave, valor) VALUES ($1,$2) ON CONFLICT (clave) DO UPDATE SET valor=$2', [k, JSON.stringify(v)]);
  const config = async () => ({ ...CONFIG_BASE, ...((await leer('ajustes')) || {}) });

  // ---------- lectura de las reservas ----------
  async function bajar(local) {
    const { privateKey } = await leer('firma');
    const hora = String(Date.now());
    const firma = crypto.sign(null, Buffer.from(`clientes|${local}|${hora}`), privateKey).toString('base64');
    const r = await fetch(ORIGEN[local], { headers: { 'x-clientes-hora': hora, 'x-clientes-firma': firma }, signal: AbortSignal.timeout(60000) });
    if (!r.ok) throw new Error(`respondió ${r.status}`);
    const j = await r.json();
    if (!j.ok || !Array.isArray(j.reservas)) throw new Error('respuesta inesperada');
    return j.reservas;
  }

  async function aplicar(local, reservas) {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      const previas = (await c.query(`SELECT local, ref, cliente_id, fecha::text, hora, personas, estado, nombre, telefono, email, nacimiento::text, rating, comentario FROM cliente_reservas`)).rows;
      const conocidas = new Map(previas.filter((p) => p.local === local).map((p) => [p.ref, p]));
      const porTel = new Map(), porMail = new Map();
      const indexar = (r, id) => {
        const t = telClave(r.telefono), m = mailClave(r.email);
        if (t) porTel.set(t, id);
        if (m) { if (!porMail.has(m)) porMail.set(m, []); porMail.get(m).push({ id, n: sinAcentos(r.nombre).split(' ')[0], nac: nacValido(r.nacimiento) }); }
      };
      previas.forEach((p) => indexar(p, p.cliente_id));
      const unir = async (queda, sale) => {
        await c.query('UPDATE cliente_reservas SET cliente_id=$1 WHERE cliente_id=$2', [queda, sale]);
        await c.query('INSERT INTO cliente_saludos (cliente_id, anio, fecha) SELECT $1, anio, fecha FROM cliente_saludos WHERE cliente_id=$2 ON CONFLICT DO NOTHING', [queda, sale]);
        await c.query('DELETE FROM cliente_saludos WHERE cliente_id=$1', [sale]);
        await c.query(`UPDATE clientes a SET m_nombre=COALESCE(a.m_nombre,b.m_nombre), m_nacimiento=COALESCE(a.m_nacimiento,b.m_nacimiento), m_genero=COALESCE(a.m_genero,b.m_genero),
          notas=NULLIF(CONCAT_WS(E'\\n', NULLIF(a.notas,''), NULLIF(b.notas,'')),''), no_contactar=a.no_contactar OR b.no_contactar FROM clientes b WHERE a.id=$1 AND b.id=$2`, [queda, sale]);
        await c.query('DELETE FROM clientes WHERE id=$1', [sale]);
        for (const [k, v] of porTel) if (v === sale) porTel.set(k, queda);
        for (const l of porMail.values()) for (const x of l) if (x.id === sale) x.id = queda;
        for (const p of conocidas.values()) if (p.cliente_id === sale) p.cliente_id = queda;
      };

      const vistas = new Set();
      const ordenadas = reservas.filter((r) => r && r.ref && /^\d{4}-\d{2}-\d{2}$/.test(r.fecha)).sort((a, b) => (a.fecha < b.fecha ? -1 : 1));
      for (const o of ordenadas) {
        const r = {
          ref: String(o.ref), fecha: o.fecha, hora: o.hora || null, personas: Number(o.personas) || null,
          estado: ESTADOS.includes(o.estado) ? o.estado : 'confirmada',
          nombre: String(o.nombre || '').trim().slice(0, 200) || null, telefono: String(o.telefono || '').trim().slice(0, 60) || null,
          email: mailClave(o.email), nacimiento: nacValido(o.nacimiento),
          rating: Number(o.rating) || null, comentario: o.comentario ? String(o.comentario).slice(0, 2000) : null,
        };
        if (vistas.has(r.ref)) continue;
        vistas.add(r.ref);
        const p = conocidas.get(r.ref);
        if (p) {
          if (Object.keys(r).some((k) => (r[k] ?? null) !== (p[k] ?? null))) {
            await c.query(`UPDATE cliente_reservas SET fecha=$3,hora=$4,personas=$5,estado=$6,nombre=$7,telefono=$8,email=$9,nacimiento=$10,rating=$11,comentario=$12 WHERE local=$1 AND ref=$2`,
              [local, r.ref, r.fecha, r.hora, r.personas, r.estado, r.nombre, r.telefono, r.email, r.nacimiento, r.rating, r.comentario]);
          }
          continue;
        }
        const t = telClave(r.telefono), n = sinAcentos(r.nombre).split(' ')[0];
        const deTel = t ? porTel.get(t) : undefined;
        const m = r.email ? (porMail.get(r.email) || []).find((x) => (x.n && x.n === n) || (x.nac && x.nac === r.nacimiento)) : null;
        let id = deTel ?? (m && m.id);
        if (deTel && m && m.id !== deTel) { id = Math.min(deTel, m.id); await unir(id, Math.max(deTel, m.id)); }
        if (!id) id = (await c.query('INSERT INTO clientes (nombre) VALUES ($1) RETURNING id', [r.nombre])).rows[0].id;
        await c.query(`INSERT INTO cliente_reservas (local,ref,cliente_id,fecha,hora,personas,estado,nombre,telefono,email,nacimiento,rating,comentario) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
          [local, r.ref, id, r.fecha, r.hora, r.personas, r.estado, r.nombre, r.telefono, r.email, r.nacimiento, r.rating, r.comentario]);
        indexar(r, id);
      }
      // Pichincha borra la reserva cuando se cancela. Solo se dan por canceladas las que faltan de hoy en
      // adelante: el historial de visitas no se pierde aunque se borre algo en el sistema de reservas.
      if (ordenadas.length) {
        const hoy = hoyAR();
        for (const p of conocidas.values()) {
          if (!vistas.has(p.ref) && p.fecha >= hoy && p.estado === 'confirmada') await c.query(`UPDATE cliente_reservas SET estado='cancelada' WHERE local=$1 AND ref=$2`, [local, p.ref]);
        }
      }
      // los datos de la ficha salen de la reserva más nueva que los tenga
      await c.query(`
        UPDATE clientes c SET nombre=x.nombre, telefono=x.telefono, email=x.email, nacimiento=x.nacimiento FROM (
          SELECT cliente_id,
            (array_agg(nombre ORDER BY fecha DESC) FILTER (WHERE nombre IS NOT NULL))[1] nombre,
            (array_agg(telefono ORDER BY fecha DESC) FILTER (WHERE telefono IS NOT NULL))[1] telefono,
            (array_agg(email ORDER BY fecha DESC) FILTER (WHERE email IS NOT NULL))[1] email,
            (array_agg(nacimiento ORDER BY fecha DESC) FILTER (WHERE nacimiento IS NOT NULL))[1] nacimiento
          FROM cliente_reservas GROUP BY cliente_id) x
        WHERE x.cliente_id=c.id AND (c.nombre,c.telefono,c.email,c.nacimiento) IS DISTINCT FROM (x.nombre,x.telefono,x.email,x.nacimiento)`);
      await c.query('COMMIT');
      return ordenadas.length;
    } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
  }

  let enCurso = null;
  function sincronizar() {
    if (!enCurso) {
      enCurso = (async () => {
        await listo;
        const estado = (await leer('estado')) || {};
        for (const local of LOCALES) {
          const e = { ...(estado[local] || {}) };
          try { e.reservas = await aplicar(local, await bajar(local)); e.ok = new Date().toISOString(); e.error = null; }
          catch (err) { e.error = String(err.message || err).slice(0, 200); console.error(`Clientes ${local}:`, e.error); }
          estado[local] = e;
        }
        await guardar('estado', estado);
        return estado;
      })().finally(() => { enCurso = null; });
    }
    return enCurso;
  }
  const tarea = () => sincronizar().catch((e) => console.error('clientes sync:', e.message));
  setTimeout(() => { tarea(); setInterval(tarea, 10 * 60 * 1000); }, 20 * 1000);

  // ---------- rutas ----------
  app.get('/api/public/clientes-clave', ruta(async (req, res) => { res.json({ clave: (await leer('firma')).publicKey }); }));

  app.get('/api/clientes', permiso, ruta(async (req, res) => {
    const cfg = await config(), hoy = hoyAR();
    const [cl, sal, estado] = await Promise.all([
      pool.query(`
        SELECT c.id, COALESCE(c.m_nombre,c.nombre) nombre, c.telefono, c.email, COALESCE(c.m_nacimiento,c.nacimiento)::text nacimiento, c.m_genero, c.notas, c.no_contactar,
          count(*) FILTER (WHERE v AND r.local='Wheelwright')::int vw, count(*) FILTER (WHERE v AND r.local='Pichincha')::int vp,
          min(r.fecha) FILTER (WHERE v)::text primera, max(r.fecha) FILTER (WHERE v)::text ultima,
          min(r.fecha) FILTER (WHERE r.estado='confirmada' AND r.fecha>=$1::date)::text proxima,
          count(*) FILTER (WHERE r.estado='no_asistio')::int ausencias
        FROM clientes c JOIN (SELECT *, (estado='asistio' OR (NOT $2::boolean AND estado='confirmada' AND fecha<$1::date)) v FROM cliente_reservas) r ON r.cliente_id=c.id
        GROUP BY c.id`, [hoy, !!cfg.soloMarcadas]),
      pool.query('SELECT cliente_id, anio FROM cliente_saludos WHERE anio>=$1', [Number(hoy.slice(0, 4)) - 1]),
      leer('estado'),
    ]);
    res.json({
      hoy, config: cfg, estado: estado || {},
      saludos: sal.rows.map((s) => s.cliente_id + '-' + s.anio),
      clientes: cl.rows.map(({ m_genero, ...x }) => ({ ...x, genero: m_genero || inferirGenero(x.nombre), generoManual: !!m_genero, wa: (() => { const t = telClave(x.telefono); return t && t.length === 10 ? '549' + t : null; })() })),
    });
  }));

  app.get('/api/clientes/:id(\\d+)', permiso, ruta(async (req, res) => {
    const r = await pool.query(`SELECT local, fecha::text, hora, personas, estado, rating, comentario FROM cliente_reservas WHERE cliente_id=$1 ORDER BY fecha DESC, hora DESC`, [req.params.id]);
    res.json({ reservas: r.rows });
  }));

  app.put('/api/clientes/:id(\\d+)', permiso, ruta(async (req, res) => {
    const b = req.body || {};
    const nac = b.nacimiento ? nacValido(b.nacimiento) : null;
    if (b.nacimiento && !nac) return res.status(400).json({ error: 'La fecha de nacimiento no es válida' });
    if (b.genero && !['F', 'M', 'X'].includes(b.genero)) return res.status(400).json({ error: 'Género inválido' });
    // lo que quedó igual a lo que viene de la reserva no se guarda como corrección
    await pool.query(`UPDATE clientes SET m_nombre=NULLIF($2,nombre), m_nacimiento=CASE WHEN $3::date IS DISTINCT FROM nacimiento THEN $3::date END, m_genero=$4, notas=$5, no_contactar=$6 WHERE id=$1`,
      [req.params.id, String(b.nombre || '').trim().slice(0, 200) || null, nac, b.genero || null, String(b.notas || '').trim().slice(0, 4000) || null, !!b.no_contactar]);
    res.json({ ok: true });
  }));

  app.post('/api/clientes/:id(\\d+)/saludo', permiso, ruta(async (req, res) => {
    const anio = Number(req.body && req.body.anio);
    if (!Number.isInteger(anio) || anio < 2020 || anio > 2100) return res.status(400).json({ error: 'Año inválido' });
    if (req.body.hecho) await pool.query('INSERT INTO cliente_saludos (cliente_id, anio) VALUES ($1,$2) ON CONFLICT DO NOTHING', [req.params.id, anio]);
    else await pool.query('DELETE FROM cliente_saludos WHERE cliente_id=$1 AND anio=$2', [req.params.id, anio]);
    res.json({ ok: true });
  }));

  app.put('/api/clientes-ajustes', permiso, ruta(async (req, res) => {
    const b = req.body || {}, n = ['recurrente', 'frecuente', 'vip'].map((k) => Number(b[k]));
    if (!n.every(Number.isInteger) || n[0] < 2 || n[1] <= n[0] || n[2] <= n[1]) return res.status(400).json({ error: 'Las visitas tienen que ir de menor a mayor, desde 2' });
    const mensaje = String(b.mensaje || '').trim().slice(0, 1000);
    if (!mensaje) return res.status(400).json({ error: 'Falta el mensaje de cumpleaños' });
    await guardar('ajustes', { recurrente: n[0], frecuente: n[1], vip: n[2], soloMarcadas: !!b.soloMarcadas, mensaje });
    res.json({ ok: true });
  }));

  app.post('/api/clientes-sync', permiso, ruta(async (req, res) => { res.json({ estado: await sincronizar() }); }));

  app.get(['/clientes', '/clientes/'], (req, res) => res.sendFile(require('path').join(__dirname, 'public', 'clientes.html')));
};
module.exports.telClave = telClave;
module.exports.inferirGenero = inferirGenero;
