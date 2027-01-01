// =====================================================================
// ---------- CAJA (POS) de los locales ----------
// Página: /administracion/caja · API: /api/caja/*
// Los vinos salen de la tabla `vinos` (la que sincronizan las planillas "VINOS VINITO ... costos")
// y su stock es la suma de `vino_movimientos` de cada local: la caja agrega 'venta' (botella cerrada)
// y 'copa' (botella abierta para servir copas). El conteo semanal sigue corrigiendo con 'ajuste'.
// Los traslados de la planilla "vinos de wheel a Pich" se pasan a 'transferencia' (baja en
// Wheelwright, alta en Pichincha) y los vinos que Pichincha no tenía se copian a su planilla de costos.
// Las contraseñas de caja se guardan con scrypt: el repo es público, nunca van en el código.
// =====================================================================
const crypto = require('crypto');
const path = require('path');

const LOCALES = ['Wheelwright', 'Pichincha'];
// en la PC del local (local.js) la caja corre con su propia base y sincroniza con la nube (caja-sync.js)
const MODO_LOCAL = LOCALES.includes(process.env.CAJA_MODO_LOCAL) ? process.env.CAJA_MODO_LOCAL : null;
const MEDIOS = ['Efectivo', 'Débito', 'Crédito', 'Mercado Pago', 'Transferencia'];
const MEDIOS_TARJETA = ['Débito', 'Crédito'];
// tarjeta y QR piden el número de cupón (para conciliar con el posnet / Mercado Pago)
const MEDIOS_CUPON = ['Débito', 'Crédito', 'Mercado Pago'];
const OPERACIONES = {
  ingreso: { nombre: 'Ingreso a caja', signo: 1 },
  socio: { nombre: 'Retiro de socio', signo: -1 },
  proveedor: { nombre: 'Pago a proveedor', signo: -1 },
  personal: { nombre: 'Pago a personal', signo: -1 },
  gastos: { nombre: 'Gastos varios', signo: -1 },
  egreso: { nombre: 'Egreso de caja', signo: -1 },
};
const MOTIVOS_ANULACION = ['Error de carga', 'El cliente lo rechazó', 'Demora en la entrega', 'Producto en mal estado', 'Otro'];
const BILLETES = [20000, 10000, 2000, 1000, 500, 200, 100];

const CONFIG_INICIAL = {
  comision_tarjeta: 6,
  // servicio de mesa por comensal, en los turnos de la lista (la carta del mediodía ya lo incluye en los menús)
  servicio_mesa: { monto: 4500, franjas: ['Tarde/noche', 'Noche'] },
  cambio_sugerido: 50000,
  emails_cierre: [],
  envio_auto: true,
  socios: ['Fede', 'Bocha', 'Martín', 'Ivo', 'Matías', 'Juan', 'Nico'],
  // mozos que el encargado puede asignar a cada mesa
  mozos: ['Donato', 'Luciano', 'Catriel', 'Nadia'],
  turnos: {
    Wheelwright: [{ nombre: 'Mañana/mediodía', horario: '08:00 a 16:00', pasa_mesas: true }, { nombre: 'Tarde/noche', horario: '16:00 a 02:00', pasa_mesas: false }],
    Pichincha: [{ nombre: 'Noche', horario: '19:00 a 02:00', pasa_mesas: false }],
  },
  // los traslados de la planilla se pasan al stock desde esta fecha (los anteriores ya están en los conteos)
  traslados_desde: null,
};

// Plano de Wheelwright (planta baja según el plano del local). x, y, w, h en % del sector.
const MESAS_WHEELWRIGHT = (() => {
  const out = [];
  const m = (sector, id, corto, nombre, cx, cy, w, h, lugares, redonda) =>
    out.push({ id, local: 'Wheelwright', sector, corto, nombre, x: +(cx - w / 2).toFixed(2), y: +(cy - h / 2).toFixed(2), w, h, lugares, redonda: !!redonda });
  [[6, 15.6, 23.8], [7, 28.0, 24.1], [5, 62.5, 15.5], [4, 72.0, 24.5], [11, 48.3, 39.7], [12, 48.3, 47.8], [3, 80.5, 44.4], [2, 80.5, 52.5],
    [8, 14.4, 55.2], [9, 14.4, 62.9], [10, 14.4, 71.1], [13, 47.5, 64.6], [1, 80.5, 71.4], [14, 24.1, 90.5], [15, 33.4, 90.5], [16, 42.9, 90.5]]
    .sort((a, b) => a[0] - b[0]).forEach(([n, cx, cy]) => m('Salón azul', 'W-S' + n, String(n), 'Mesa ' + n, cx, cy, 9, 7.6, 2));
  m('Salón rojo', 'W-17', '17', 'Mesa 17', 34.2, 19.4, 31.7, 16.7, 2);
  m('Salón rojo', 'W-117', '117', 'Mesa 117', 66.5, 19.4, 33, 16.7, 2);
  m('Salón rojo', 'W-18', '18', 'Mesa 18', 19.5, 69.4, 19.5, 38.9, 6, true);
  m('Salón rojo', 'W-19', '19', 'Mesa 19', 57.3, 69.4, 19.5, 38.9, 6, true);
  [1, 2, 3, 4].forEach((n) => m('Barra', 'W-B' + n, 'B' + n, 'Barra ' + n, 12 + (n - 1) * 25.3, 30, 11, 32, 1, true));
  [1, 2, 3, 4, 5, 6, 7, 8].forEach((n) => m('Vereda', 'W-V' + n, 'V' + n, 'Vereda ' + n, 14 + ((n - 1) % 4) * 24, n <= 4 ? 36 : 74, 13, 22, 2));
  m('Planta alta', 'W-A0', 'Mesón', 'Mesón (planta alta)', 50, 30, 72, 24, 12);
  m('Planta alta', 'W-A1', 'A1', 'Alta 1', 27, 74, 22, 28, 4);
  m('Planta alta', 'W-A2', 'A2', 'Alta 2', 73, 74, 22, 28, 4);
  return out;
})();

// Plano de Pichincha. Afuera: el mozo le pone a cada mesa el número que quiera (nombrable).
const MESAS_PICHINCHA = (() => {
  const out = [];
  const m = (sector, id, corto, nombre, cx, cy, w, h, lugares, extra = {}) =>
    out.push({ id, local: 'Pichincha', sector, corto, nombre, x: +(cx - w / 2).toFixed(2), y: +(cy - h / 2).toFixed(2), w, h, lugares, redonda: !!extra.redonda, nombrable: !!extra.nombrable });
  m('Planta baja', 'P-100', '100', 'Mesa 100', 30, 26, 36, 20, 2);
  m('Planta baja', 'P-101', '101', 'Mesa 101', 70, 26, 36, 20, 2);
  m('Planta baja', 'P-103', '103', 'Mesa 103', 30, 70, 16, 22, 2);
  m('Planta baja', 'P-104', '104', 'Mesa 104', 70, 70, 16, 22, 2);
  [1, 2, 3, 4, 5].forEach((n) => m('Barra', 'P-B' + n, 'B' + n, 'Barra ' + n, 10 + (n - 1) * 20, 50, 11, 34, 1, { redonda: true }));
  for (let i = 0; i < 12; i++) m('Afuera', 'P-AF' + (i + 1), 'A' + (i + 1), 'Afuera ' + (i + 1), 12.5 + (i % 4) * 25, 17 + Math.floor(i / 4) * 33, 15, 22, 2, { nombrable: true });
  for (let i = 0; i < 16; i++) m('Planta alta', 'P-A' + (i + 1), String(i + 1), 'Mesa ' + (i + 1), 12.5 + (i % 4) * 25, 12.5 + Math.floor(i / 4) * 25, 15, 18, 2);
  return out;
})();

// Mesa especial de cada local: ahí se cargan las botellas que se abren para vender por copa (sin cargo, descuentan stock)
const MESAS_COPA = [['W-COPA', 'Wheelwright'], ['P-COPA', 'Pichincha']].map(([id, local]) =>
  ({ id, local, sector: 'Vino por copa', corto: 'VINO POR COPA', nombre: 'Vino por copa', x: 20, y: 20, w: 60, h: 60, lugares: 0, redonda: false }));
const esMesaCopa = (id) => /-COPA$/.test(String(id || ''));

// Productos que no son vino (los vinos vienen de la tabla vinos). Precios y costos de ejemplo: se editan en Configuración.
const PRODUCTOS_INICIALES = [
  ['Tapas', 'Tabla de quesos', 'Para 2', 18000, 6200, 'cocina'], ['Tapas', 'Tabla mixta', 'Fiambres y quesos', 24000, 9100, 'cocina'],
  ['Tapas', 'Croquetas', 'x4', 9500, 2600, 'cocina'], ['Tapas', 'Pan y oliva', 'Para compartir', 3500, 700, 'cocina'],
  ['Platos', 'Provoleta', 'Con chimichurri', 12000, 4300, 'cocina'], ['Platos', 'Ojo de bife', 'Con papas', 28000, 12600, 'cocina'],
  ['Platos', 'Risotto de hongos', 'Vegetariano', 19000, 5900, 'cocina'],
  ['Café y dulces', 'Café', 'Espresso', 3500, 600, 'barra'], ['Café y dulces', 'Cortado', '', 3800, 750, 'barra'],
  ['Café y dulces', 'Flan casero', 'Con dulce de leche', 7000, 1800, 'cocina'], ['Café y dulces', 'Volcán de chocolate', 'Con helado', 8500, 2700, 'cocina'],
  ['Sin alcohol', 'Agua', 'Con o sin gas', 3500, 900, 'barra'], ['Sin alcohol', 'Gaseosa', 'Línea Coca-Cola', 4000, 1300, 'barra'],
  ['Sin alcohol', 'Limonada', 'Jengibre y menta', 5500, 1100, 'barra'],
];

// ---------- contraseñas ----------
function hashPass(pass) {
  const salt = crypto.randomBytes(16).toString('hex');
  return salt + ':' + crypto.scryptSync(String(pass), salt, 64).toString('hex');
}
function checkPass(pass, stored) {
  if (!stored || !stored.includes(':')) return false;
  const [salt, hash] = stored.split(':');
  const calc = crypto.scryptSync(String(pass), salt, 64);
  const buf = Buffer.from(hash, 'hex');
  return buf.length === calc.length && crypto.timingSafeEqual(buf, calc);
}

module.exports = function montarCaja(app, pool, h) {
  const { num, norm, claveVino, plata, vincularLocal, leerHoja, columnasCatalogo, sheetsClient, serviceAccountEmail, leerTraslados, resolvedorVinos, marcarSkuUnicos } = h;
  const plataN = (n) => Math.round(typeof n === 'number' ? n : plata(n)); // acepta 18.000 o 18000,50
  const hoyAR = () => new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 10);

  // ---------- esquema ----------
  async function initCaja() {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS caja_config (clave TEXT PRIMARY KEY, valor JSONB);
      CREATE TABLE IF NOT EXISTS caja_usuarios (
        id SERIAL PRIMARY KEY, nombre TEXT NOT NULL, login TEXT NOT NULL, local TEXT NOT NULL,
        rol TEXT NOT NULL DEFAULT 'cajero', pass_hash TEXT NOT NULL, activo BOOLEAN DEFAULT true,
        created_at TIMESTAMPTZ DEFAULT now(), UNIQUE (login, local)
      );
      CREATE TABLE IF NOT EXISTS caja_productos (
        id SERIAL PRIMARY KEY, local TEXT, categoria TEXT NOT NULL, nombre TEXT NOT NULL, detalle TEXT,
        precio NUMERIC NOT NULL DEFAULT 0, costo NUMERIC NOT NULL DEFAULT 0, destino TEXT NOT NULL DEFAULT 'cocina',
        activo BOOLEAN DEFAULT true, orden INTEGER DEFAULT 0, created_at TIMESTAMPTZ DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS caja_mesas (
        id TEXT PRIMARY KEY, local TEXT NOT NULL, sector TEXT NOT NULL, corto TEXT NOT NULL, nombre TEXT NOT NULL,
        x NUMERIC, y NUMERIC, w NUMERIC, h NUMERIC, lugares INTEGER DEFAULT 2, redonda BOOLEAN DEFAULT false, activa BOOLEAN DEFAULT true
      );
      CREATE TABLE IF NOT EXISTS caja_turnos (
        id SERIAL PRIMARY KEY, local TEXT NOT NULL, numero INTEGER NOT NULL, franja TEXT NOT NULL,
        abierto_por TEXT, abierto_at TIMESTAMPTZ DEFAULT now(), cambio_inicial NUMERIC DEFAULT 0,
        cerrado_por TEXT, cerrado_at TIMESTAMPTZ, billetes JSONB, contado NUMERIC, esperado NUMERIC, cambio_deja NUMERIC,
        estado TEXT NOT NULL DEFAULT 'abierto'
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_caja_turno_abierto ON caja_turnos(local) WHERE estado='abierto';
      CREATE TABLE IF NOT EXISTS caja_cuentas (
        id SERIAL PRIMARY KEY, local TEXT NOT NULL, mesa_id TEXT NOT NULL, numero INTEGER, turno_id INTEGER REFERENCES caja_turnos(id),
        estado TEXT NOT NULL DEFAULT 'abierta', precuenta BOOLEAN DEFAULT false, cubiertos INTEGER DEFAULT 0,
        desc_vinos NUMERIC DEFAULT 0, desc_resto NUMERIC DEFAULT 0, interno_persona TEXT, interno_tipo TEXT,
        abierta_at TIMESTAMPTZ DEFAULT now(), cerrada_at TIMESTAMPTZ, cerrada_turno_id INTEGER, cerrada_por TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_caja_cuentas_estado ON caja_cuentas(local, estado);
      CREATE TABLE IF NOT EXISTS caja_items (
        id SERIAL PRIMARY KEY, cuenta_id INTEGER NOT NULL REFERENCES caja_cuentas(id) ON DELETE CASCADE,
        tipo TEXT NOT NULL, ref_id INTEGER NOT NULL, nombre TEXT NOT NULL, categoria TEXT, precio NUMERIC NOT NULL,
        costo_unit NUMERIC DEFAULT 0, destino TEXT NOT NULL, cantidad INTEGER NOT NULL DEFAULT 1, nota TEXT,
        cargado_por TEXT, created_at TIMESTAMPTZ DEFAULT now(), enviado_at TIMESTAMPTZ,
        anulado_at TIMESTAMPTZ, anulado_motivo TEXT, anulado_por TEXT, anulado_turno_id INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_caja_items_cuenta ON caja_items(cuenta_id);
      CREATE TABLE IF NOT EXISTS caja_pagos (
        id SERIAL PRIMARY KEY, cuenta_id INTEGER NOT NULL REFERENCES caja_cuentas(id), turno_id INTEGER REFERENCES caja_turnos(id),
        medio TEXT NOT NULL, monto NUMERIC NOT NULL, comision_pct NUMERIC DEFAULT 0, comprobante TEXT, cuit TEXT,
        usuario TEXT, created_at TIMESTAMPTZ DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS caja_movimientos (
        id SERIAL PRIMARY KEY, turno_id INTEGER NOT NULL REFERENCES caja_turnos(id), tipo TEXT NOT NULL, detalle TEXT,
        medio TEXT NOT NULL DEFAULT 'Efectivo', monto NUMERIC NOT NULL, usuario TEXT, created_at TIMESTAMPTZ DEFAULT now()
      );
      -- dónde está cada vino según la planilla de stock (la llena la nube cada 15 min; el local la baja)
      CREATE TABLE IF NOT EXISTS vino_ubicaciones (
        vino_id INTEGER NOT NULL, local TEXT NOT NULL, ubicaciones JSONB, actualizado TIMESTAMPTZ DEFAULT now(),
        PRIMARY KEY (vino_id, local)
      );
      CREATE TABLE IF NOT EXISTS caja_copas_abiertas (
        local TEXT NOT NULL, vino_id INTEGER NOT NULL REFERENCES vinos(id) ON DELETE CASCADE, copas INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (local, vino_id)
      );
      CREATE TABLE IF NOT EXISTS caja_comandas (
        id SERIAL PRIMARY KEY, local TEXT NOT NULL, destino TEXT NOT NULL, cuenta_id INTEGER, contenido JSONB NOT NULL,
        created_at TIMESTAMPTZ DEFAULT now(), impreso_at TIMESTAMPTZ
      );
      CREATE TABLE IF NOT EXISTS caja_traslados_aplicados (
        clave TEXT PRIMARY KEY, vino_id INTEGER, cantidad NUMERIC NOT NULL, fecha DATE, created_at TIMESTAMPTZ DEFAULT now()
      );
    `);
    for (const [k, v] of Object.entries(CONFIG_INICIAL)) {
      await pool.query('INSERT INTO caja_config (clave, valor) VALUES ($1, $2) ON CONFLICT DO NOTHING',
        [k, JSON.stringify(k === 'traslados_desde' ? hoyAR() : v)]);
    }
    await pool.query('ALTER TABLE caja_cuentas ADD COLUMN IF NOT EXISTS desc_total NUMERIC DEFAULT 0');
    await pool.query('ALTER TABLE caja_productos ADD COLUMN IF NOT EXISTS origen TEXT');
    await pool.query('ALTER TABLE caja_items ADD COLUMN IF NOT EXISTS anulado_mesa TEXT');
    await pool.query('ALTER TABLE caja_mesas ADD COLUMN IF NOT EXISTS extra BOOLEAN DEFAULT false');
    await pool.query('ALTER TABLE caja_cuentas ADD COLUMN IF NOT EXISTS mozo TEXT');
    await pool.query('ALTER TABLE caja_cuentas ADD COLUMN IF NOT EXISTS alias TEXT');
    // nota de crédito de la mesa: la hace el encargado en la PC principal, siempre con el motivo
    await pool.query(`ALTER TABLE caja_cuentas ADD COLUMN IF NOT EXISTS nc_monto NUMERIC DEFAULT 0;
      ALTER TABLE caja_cuentas ADD COLUMN IF NOT EXISTS nc_motivo TEXT;
      ALTER TABLE caja_cuentas ADD COLUMN IF NOT EXISTS nc_por TEXT;
      ALTER TABLE caja_cuentas ADD COLUMN IF NOT EXISTS nc_at TIMESTAMPTZ`);
    await pool.query('ALTER TABLE caja_mesas ADD COLUMN IF NOT EXISTS nombrable BOOLEAN DEFAULT false');
    await pool.query('ALTER TABLE caja_productos ADD COLUMN IF NOT EXISTS extra_cocina TEXT');
    await pool.query('ALTER TABLE caja_pagos ADD COLUMN IF NOT EXISTS cupon TEXT');
    await pool.query('ALTER TABLE caja_movimientos ADD COLUMN IF NOT EXISTS destinatario TEXT');
    // personal que ficha con su DNI (lo carga el admin en la nube; el local lo baja) y sus fichadas (las hace el reloj de cada local)
    await pool.query(`
      CREATE TABLE IF NOT EXISTS caja_personal (
        id SERIAL PRIMARY KEY, nombre TEXT NOT NULL, dni TEXT NOT NULL, activo BOOLEAN DEFAULT true, created_at TIMESTAMPTZ DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS caja_fichadas (
        id SERIAL PRIMARY KEY, personal_id INTEGER NOT NULL, local TEXT NOT NULL, tipo TEXT NOT NULL, momento TIMESTAMPTZ NOT NULL DEFAULT now(),
        origen TEXT DEFAULT 'reloj', usuario TEXT, nota TEXT, anulada BOOLEAN DEFAULT false, created_at TIMESTAMPTZ DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS idx_caja_fichadas_persona ON caja_fichadas(personal_id, local, momento);
      ALTER TABLE caja_personal ADD COLUMN IF NOT EXISTS dni TEXT;
      ALTER TABLE caja_personal ADD COLUMN IF NOT EXISTS activo BOOLEAN DEFAULT true;`);
    await pool.query(`CREATE TABLE IF NOT EXISTS caja_reportes (
      turno_id INTEGER PRIMARY KEY REFERENCES caja_turnos(id), asunto TEXT, html TEXT, destinatarios TEXT,
      enviado_at TIMESTAMPTZ, error TEXT, created_at TIMESTAMPTZ DEFAULT now())`);
    // en el local, mesas, carta y usuarios vienen de la nube: no se siembra nada
    if (MODO_LOCAL) return;
    // en la nube un DNI es de una sola persona (en el local no se exige: manda lo que baja de la nube)
    await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS idx_caja_personal_dni ON caja_personal(dni)').catch((e) => console.error('Índice de DNI del personal:', e.message));
    // plano de Pichincha: se actualiza en cada arranque; las mesas viejas se dan de baja si no tienen cuenta abierta
    for (const t of MESAS_PICHINCHA) {
      await pool.query(`INSERT INTO caja_mesas (id, local, sector, corto, nombre, x, y, w, h, lugares, redonda, nombrable, activa) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,true)
        ON CONFLICT (id) DO UPDATE SET sector=EXCLUDED.sector, corto=EXCLUDED.corto, nombre=EXCLUDED.nombre, x=EXCLUDED.x, y=EXCLUDED.y, w=EXCLUDED.w, h=EXCLUDED.h,
          lugares=EXCLUDED.lugares, redonda=EXCLUDED.redonda, nombrable=EXCLUDED.nombrable, activa=true`,
        [t.id, t.local, t.sector, t.corto, t.nombre, t.x, t.y, t.w, t.h, t.lugares, t.redonda, t.nombrable]);
    }
    await pool.query(`UPDATE caja_mesas m SET activa=false WHERE m.local='Pichincha' AND m.activa AND NOT m.extra AND m.id <> 'P-COPA' AND NOT (m.id = ANY($1::text[]))
      AND NOT EXISTS (SELECT 1 FROM caja_cuentas c WHERE c.mesa_id=m.id AND c.estado='abierta')`, [MESAS_PICHINCHA.map((t) => t.id)]);
    const nm = await pool.query("SELECT COUNT(*)::int AS n FROM caja_mesas WHERE local='Wheelwright' AND NOT extra AND id <> 'W-COPA'");
    if (!nm.rows[0].n) {
      for (const t of MESAS_WHEELWRIGHT.filter((x) => x.local === 'Wheelwright')) {
        await pool.query('INSERT INTO caja_mesas (id, local, sector, corto, nombre, x, y, w, h, lugares, redonda) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',
          [t.id, t.local, t.sector, t.corto, t.nombre, t.x, t.y, t.w, t.h, t.lugares, t.redonda]);
      }
    }
    for (const t of MESAS_COPA) {
      await pool.query('INSERT INTO caja_mesas (id, local, sector, corto, nombre, x, y, w, h, lugares, redonda) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT (id) DO NOTHING',
        [t.id, t.local, t.sector, t.corto, t.nombre, t.x, t.y, t.w, t.h, t.lugares, t.redonda]);
    }
    // la copa se cobra con dos precios, iguales en ambos locales (editables en Configuración); el costo va al abrir la botella
    await pool.query(`UPDATE caja_productos SET nombre='Copa de vino 7000', precio=7000 WHERE nombre='Copa de vino'
      AND NOT EXISTS (SELECT 1 FROM caja_productos WHERE nombre='Copa de vino 7000')`);
    for (const [nombre, precio, orden] of [['Copa de vino 7000', 7000, -2], ['Copa de vino 8000', 8000, -1]]) {
      await pool.query(`INSERT INTO caja_productos (categoria, nombre, detalle, precio, costo, destino, orden)
        SELECT 'Vinos por copa', $1::text, '', $2::numeric, 0, 'barra', $3::int WHERE NOT EXISTS (SELECT 1 FROM caja_productos WHERE nombre=$1::text)`, [nombre, precio, orden]);
    }
    const np = await pool.query('SELECT COUNT(*)::int AS n FROM caja_productos');
    if (!np.rows[0].n) {
      let o = 0;
      for (const [categoria, nombre, detalle, precio, costo, destino] of PRODUCTOS_INICIALES) {
        await pool.query('INSERT INTO caja_productos (categoria, nombre, detalle, precio, costo, destino, orden) VALUES ($1,$2,$3,$4,$5,$6,$7)',
          [categoria, nombre, detalle, precio, costo, destino, o++]);
      }
    }
    // usuarios de caja iniciales: la contraseña sale de las variables de Railway (nunca del código)
    for (const [local, envVar] of [['Wheelwright', 'CAJA_PASS_WHEELWRIGHT'], ['Pichincha', 'CAJA_PASS_PICHINCHA']]) {
      if (!process.env[envVar]) continue;
      await pool.query(`INSERT INTO caja_usuarios (nombre, login, local, rol, pass_hash) VALUES ($1,'caja',$2,'cajero',$3)
        ON CONFLICT (login, local) DO NOTHING`, ['Caja ' + local, local, hashPass(process.env[envVar])]);
    }
  }
  const listo = initCaja().catch((err) => console.error('Error creando tablas de caja:', err));

  async function config() {
    const r = await pool.query('SELECT clave, valor FROM caja_config');
    const c = { ...CONFIG_INICIAL };
    r.rows.forEach((x) => { c[x.clave] = x.valor; });
    return c;
  }

  // ---------- sesión ----------
  // req.session.caja = { id, nombre, local, rol } · el admin de VINITO gestión entra como admin de caja
  function quien(req) {
    if (req.session.caja) return req.session.caja;
    if (req.session.role === 'admin') return { id: 0, nombre: 'Administrador', local: req.session.cajaLocal || 'Wheelwright', rol: 'admin' };
    return null;
  }
  function requireCaja(req, res, next) {
    const u = quien(req);
    if (!u) return res.status(401).json({ error: 'Ingresá con tu usuario de caja' });
    // en el local, el encargado opera solo en la PC principal: en la PC de mozos entran únicamente los mozos
    if (MODO_LOCAL && u.rol !== 'mozo' && !esPrincipal(req)) return res.status(401).json({ error: 'En esta PC entran solo los mozos' });
    req.caja = u;
    next();
  }
  function requireCajaAdmin(req, res, next) {
    const u = quien(req);
    if (!u || u.rol !== 'admin') return res.status(403).json({ error: 'Solo un administrador puede hacer esto' });
    req.caja = u;
    next();
  }
  // mozo: solo abre mesas, agrega productos y envía comandas. Todo lo demás, el encargado desde la caja principal
  function soloEncargado(req, res, next) {
    if (req.caja && req.caja.rol === 'mozo') return res.status(403).json({ error: 'Esto lo hace el encargado desde la caja principal' });
    next();
  }
  const err500 = (res, err, msg) => { console.error(err); res.status(err.status || 500).json({ error: err.status ? err.message : msg }); };
  const fallo = (status, message) => Object.assign(new Error(message), { status });

  // cuándo consultó por última vez el agente de impresión de cada local (para avisar si se cerró)
  const ultimaConsultaAgente = {};
  async function estadoImpresion(local) {
    const ult = ultimaConsultaAgente[local] || 0;
    const r = (await pool.query(`SELECT COUNT(*)::int AS n FROM caja_comandas WHERE local=$1 AND impreso_at IS NULL
      AND created_at < now() - interval '20 seconds' AND created_at > now() - interval '6 hours'`, [local]).catch(() => ({ rows: [{ n: 0 }] }))).rows[0];
    // conectada: null = todavía no consultó desde que arrancó el servidor
    return { conectada: ult ? Date.now() - ult < 30000 : null, sinImprimir: r.n };
  }

  // en la nube: un local que funciona con su servidor queda de solo lectura (se ve todo, no se opera)
  const LIBRES = /^\/(login|logout|admin\/|impresion\/|sync\/)/;
  if (!MODO_LOCAL) {
    app.use('/api/caja', async (req, res, next) => {
      if (req.method === 'GET' || LIBRES.test(req.path)) return next();
      const u = quien(req);
      if (!u) return next();
      try {
        const cfg = await config();
        if ((cfg.modo_local || []).includes(u.local)) return res.status(409).json({ error: `Vinito ${u.local} funciona con el servidor del local: usá la caja desde las PCs del local.` });
      } catch (e) { /* si falla la lectura, sigue como siempre */ }
      next();
    });
  }

  // mozos asignables por local (antes era una sola lista, que era la de Wheelwright)
  const MOZO_DEFECTO = 'MOSTRADOR';   // cada mesa nueva arranca con este mozo; el encargado lo cambia
  const mozosDe = (cfg, local) => { const m = cfg.mozos; return Array.isArray(m) ? (local === 'Wheelwright' ? m : []) : ((m || {})[local] || []); };
  // en el servidor del local: la PC principal es la misma máquina del servidor
  const esPrincipal = (req) => ['::1', '127.0.0.1', '::ffff:127.0.0.1'].includes(String(req.socket.remoteAddress || ''));
  const fallasLogin = new Map();
  // PCs autorizadas a abrir la caja de los locales desde afuera (la de Fede): el admin la autoriza una vez desde Configuración
  // y queda una cookie larga en ese navegador; en la nube se guarda solo su huella
  const COOKIE_PC = 'caja_pc';
  const huella = (t) => require('crypto').createHash('sha256').update(String(t)).digest('hex');
  function cookiePc(req) {
    const m = /(?:^|;\s*)caja_pc=([A-Za-z0-9_-]{32,})/.exec(req.headers.cookie || '');
    return m ? m[1] : null;
  }
  function pcAutorizada(req, cfg) {
    const t = cookiePc(req);
    return !!t && (cfg.pcs_autorizadas || []).some((p) => p.huella === huella(t));
  }   // intentos fallidos por usuario (el PIN de los mozos es corto)
  app.post('/api/caja/login', async (req, res) => {
    await listo;
    const { local, login, password } = req.body || {};
    if (!LOCALES.includes(local)) return res.status(400).json({ error: 'Elegí el local' });
    if (MODO_LOCAL && local !== MODO_LOCAL) return res.status(400).json({ error: `Esta PC es la caja de ${MODO_LOCAL}` });
    const clave = local + '|' + String(login || '').trim().toLowerCase();
    const fallas = (fallasLogin.get(clave) || []).filter((t) => Date.now() - t < 60000);
    if (fallas.length >= 5) return res.status(429).json({ error: 'Demasiados intentos con este usuario: esperá un minuto' });
    try {
      const r = await pool.query('SELECT * FROM caja_usuarios WHERE lower(login)=lower($1) AND local=$2 AND activo', [String(login || '').trim(), local]);
      const u = r.rows[0];
      if (!u || !checkPass(password, u.pass_hash)) { fallas.push(Date.now()); fallasLogin.set(clave, fallas); return res.status(401).json({ error: u && u.rol === 'mozo' ? 'PIN incorrecto' : 'Usuario o contraseña incorrectos para este local' }); }
      fallasLogin.delete(clave);
      // en la PC principal del local entra solo el encargado (los mozos usan su PC)
      if (MODO_LOCAL && esPrincipal(req) && u.rol === 'mozo') return res.status(403).json({ error: 'En la caja principal entra solo el encargado. Los mozos usan la PC de mozos.' });
      if (MODO_LOCAL && !esPrincipal(req) && u.rol !== 'mozo') return res.status(403).json({ error: 'En esta PC entran solo los mozos. El encargado usa la caja principal.' });
      // cada local se opera solo desde sus PCs: si el local tiene su servidor, en la nube solo entra el admin
      if (!MODO_LOCAL && u.rol !== 'admin') {
        const cfgL = await config();
        if ((cfgL.modo_local || []).includes(local) && !pcAutorizada(req, cfgL)) return res.status(403).json({ error: `La caja de ${local} se abre solo desde las PCs de ${local}` });
      }
      req.session.caja = { id: u.id, nombre: u.nombre, local: u.local, rol: u.rol };
      res.json({ usuario: req.session.caja });
    } catch (err) { err500(res, err, 'Error al ingresar'); }
  });
  app.post('/api/caja/logout', (req, res) => { delete req.session.caja; res.json({ ok: true }); });
  // el admin de gestión elige con qué local trabaja
  app.post('/api/caja/admin/local', requireCajaAdmin, (req, res) => {
    if (!LOCALES.includes(req.body.local)) return res.status(400).json({ error: 'Local inválido' });
    if (req.session.caja) req.session.caja.local = req.body.local; else req.session.cajaLocal = req.body.local;
    res.json({ ok: true });
  });

  // ---------- cálculo de una cuenta ----------
  // srvUnit: servicio de mesa por comensal en el turno de la cuenta (0 si no corresponde)
  function totales(cuenta, items, srvUnit = 0) {
    let vinos = 0, resto = 0;
    for (const it of items) {
      if (it.anulado_at) continue;
      const v = num(it.precio) * num(it.cantidad);
      if (it.tipo === 'vino_botella' || it.tipo === 'vino_copa' || it.categoria === 'Vinos por copa') vinos += v; else resto += v;
    }
    const dv = Math.round(vinos * num(cuenta.desc_vinos) / 100), dr = Math.round(resto * num(cuenta.desc_resto) / 100);
    const sub = vinos + resto - dv - dr, dt = Math.round(sub * num(cuenta.desc_total) / 100);
    // el servicio de mesa va aparte: no entra en los descuentos
    const servicio = esMesaCopa(cuenta.mesa_id) ? 0 : Math.round(num(srvUnit)) * Math.max(0, num(cuenta.cubiertos));
    // la nota de crédito se resta al final y nunca deja la cuenta en negativo
    const nc = Math.min(Math.max(0, Math.round(num(cuenta.nc_monto))), Math.max(0, sub - dt + servicio));
    return { vinos, resto, desc_vinos_monto: dv, desc_resto_monto: dr, desc_total_monto: dt, servicio, servicio_unit: Math.round(num(srvUnit)), nc_monto: nc, total: sub - dt + servicio - nc };
  }
  // bebidas: vinos, copas y lo que viene de la hoja de tragos o bebidas (incluye cafetería). Una mesa solo con bebidas cierra sin cubiertos
  const HOJAS_BEBIDA = ['planilla:Tragos', 'planilla:Bebidas'];
  async function idsBebida(db) {
    return new Set((await db.query('SELECT id FROM caja_productos WHERE origen = ANY($1::text[])', [HOJAS_BEBIDA])).rows.map((r) => r.id));
  }
  function soloBebida(items, bebidas) {
    const vivos = items.filter((i) => !i.anulado_at);
    return vivos.length > 0 && vivos.every((i) => i.tipo === 'vino_botella' || i.tipo === 'vino_copa' || i.categoria === 'Vinos por copa' || (i.tipo === 'producto' && bebidas.has(Number(i.ref_id))));
  }
  const servicioUnit = (cfg, franja) => {
    const sm = cfg.servicio_mesa || {};
    return (sm.franjas || []).includes(franja) ? num(sm.monto) : 0;
  };
  async function servicioDeCuenta(db, c) {
    const t = (await db.query('SELECT franja FROM caja_turnos WHERE id=$1', [c.turno_id])).rows[0];
    return t ? servicioUnit(await config(), t.franja) : 0;
  }

  // ---------- impresión ----------
  // destino 'barra' = SECTOR 1 (comandera de la caja principal: vinos, café, bebidas, operaciones, cierres de mesa)
  // destino 'cocina' = SECTOR 2 (comandera de cocina: solo platos)
  const imprimir = (db, local, destino, cuentaId, contenido) =>
    db.query('INSERT INTO caja_comandas (local, destino, cuenta_id, contenido) VALUES ($1,$2,$3,$4)',
      [local, destino, cuentaId, JSON.stringify({ ...contenido, hora: new Date().toISOString() })]);
  async function imprimirCuenta(db, c, tipo, usuario, extra) {
    const m0 = (await db.query('SELECT nombre FROM caja_mesas WHERE id=$1', [c.mesa_id])).rows[0] || { nombre: c.mesa_id };
    const mesa = { nombre: nombreMesa(m0.nombre, c.alias) };
    const its = (await db.query('SELECT * FROM caja_items WHERE cuenta_id=$1 AND anulado_at IS NULL ORDER BY id', [c.id])).rows;
    const tot = totales(c, its, await servicioDeCuenta(db, c));
    await imprimir(db, c.local, 'barra', c.id, {
      tipo, mesa: mesa.nombre, comanda: c.numero, usuario, mozo: c.mozo, cubiertos: c.cubiertos,
      lineas: [...its.map((i) => ({ cantidad: i.cantidad, nombre: i.nombre, importe: num(i.precio) * i.cantidad })),
        ...(tot.nc_monto ? [{ cantidad: 1, nombre: 'Nota de credito', importe: -tot.nc_monto }] : [])],
      descuentos: { vinos: num(c.desc_vinos), resto: num(c.desc_resto), total: num(c.desc_total) }, ...tot, ...(extra || {}),
    });
  }

  // facturación con ARCA (caja-facturas.js)
  const facturas = require('./caja-facturas')(app, pool, { config, requireCaja, requireCajaAdmin, soloEncargado, esPrincipal, MODO_LOCAL, LOCALES, fallo, err500, imprimir, datosCuenta, num });

  // datos de una cuenta para imprimirla (cierre o factura)
  async function datosCuenta(db, cuentaId) {
    const c = (await db.query('SELECT * FROM caja_cuentas WHERE id=$1', [cuentaId])).rows[0];
    const m0 = (await db.query('SELECT nombre FROM caja_mesas WHERE id=$1', [c.mesa_id])).rows[0] || { nombre: c.mesa_id };
    const its = (await db.query('SELECT * FROM caja_items WHERE cuenta_id=$1 AND anulado_at IS NULL ORDER BY id', [c.id])).rows;
    const tot = totales(c, its, await servicioDeCuenta(db, c));
    return { mesa: nombreMesa(m0.nombre, c.alias), numero: c.numero, cubiertos: c.cubiertos,
      lineas: [...its.map((i) => ({ cantidad: i.cantidad, nombre: i.nombre, importe: num(i.precio) * i.cantidad })),
        ...(tot.nc_monto ? [{ cantidad: 1, nombre: 'Nota de credito', importe: -tot.nc_monto }] : [])],
      descuentos: { vinos: num(c.desc_vinos), resto: num(c.desc_resto), total: num(c.desc_total) }, ...tot };
  }

  // ---------- carta del local: vinos con stock + productos ----------
  async function carta(db, local) {
    const [vinos, prods, copas] = await Promise.all([
      db.query(`SELECT v.id, v.nombre, v.varietal, v.bodega, v.tipo, v.region, v.costo, v.precio_botella, v.precio_copa, v.copas_por_botella,
                       COALESCE((SELECT SUM(m.cantidad) FROM vino_movimientos m WHERE m.vino_id=v.id AND m.local=$1),0) AS stock,
                       (SELECT u.ubicaciones FROM vino_ubicaciones u WHERE u.vino_id=v.id AND u.local=$1) AS ubicaciones
                FROM vinos v JOIN vino_locales vl ON vl.vino_id=v.id AND vl.local=$1
                WHERE v.activo ORDER BY v.tipo, v.nombre`, [local]),
      db.query('SELECT * FROM caja_productos WHERE activo AND (local IS NULL OR local=$1) ORDER BY categoria, orden, nombre', [local]),
      db.query('SELECT vino_id, copas FROM caja_copas_abiertas WHERE local=$1', [local]),
    ]);
    const abiertas = new Map(copas.rows.map((r) => [r.vino_id, r.copas]));
    return {
      vinos: vinos.rows.map((v) => {
        const stock = num(v.stock), copasAb = abiertas.get(v.id) || 0;
        return {
          id: v.id, nombre: v.nombre, varietal: v.varietal, bodega: v.bodega, tipo: v.tipo, region: v.region || null,
          ubicaciones: Array.isArray(v.ubicaciones) ? v.ubicaciones : [],
          precio_botella: num(v.precio_botella), precio_copa: num(v.precio_copa), copas_por_botella: num(v.copas_por_botella) || 5,
          stock, copas_abiertas: copasAb,
          // sin botellas no se puede comandar: la botella necesita stock; la copa, una botella abierta o stock para abrir otra
          botella_ok: stock >= 1 && num(v.precio_botella) > 0,
          copa_ok: num(v.precio_copa) > 0 && (copasAb > 0 || stock >= 1),
          costo: num(v.costo),
        };
      }),
      productos: prods.rows.map((p) => ({ id: p.id, categoria: p.categoria, nombre: p.nombre, detalle: p.detalle, precio: num(p.precio), destino: p.destino, origen: p.origen || null, costo: num(p.costo) })),
    };
  }
  const sinCostos = (c) => ({ vinos: c.vinos.map(({ costo, ...v }) => v), productos: c.productos.map(({ costo, ...p }) => p) });

  async function turnoAbierto(db, local) {
    return (await db.query("SELECT * FROM caja_turnos WHERE local=$1 AND estado='abierto'", [local])).rows[0] || null;
  }

  // ---------- estado de la caja para el cajero ----------
  app.get('/api/caja/estado', requireCaja, async (req, res) => {
    await listo;
    const { local } = req.caja;
    try {
      const [cfg, turno, mesas, cuentas, ultimo] = await Promise.all([
        config(), turnoAbierto(pool, local),
        // las mesas agregadas que ya no tienen cuenta abierta desaparecen solas
        pool.query(`UPDATE caja_mesas m SET activa=false WHERE m.local=$1 AND m.extra AND m.activa
          AND NOT EXISTS (SELECT 1 FROM caja_cuentas c WHERE c.mesa_id=m.id AND c.estado='abierta')`, [local])
          .then(() => pool.query('SELECT * FROM caja_mesas WHERE local=$1 AND activa ORDER BY sector, id', [local])),
        pool.query("SELECT * FROM caja_cuentas WHERE local=$1 AND estado='abierta' ORDER BY id", [local]),
        pool.query("SELECT numero, franja, cerrado_por, cambio_deja FROM caja_turnos WHERE local=$1 AND estado='cerrado' ORDER BY id DESC LIMIT 1", [local]),
      ]);
      const ids = cuentas.rows.map((c) => c.id);
      const srvUnit = turno ? servicioUnit(cfg, turno.franja) : 0;
      const [items, pagos] = ids.length ? await Promise.all([
        pool.query('SELECT * FROM caja_items WHERE cuenta_id = ANY($1::int[]) ORDER BY id', [ids]),
        pool.query('SELECT cuenta_id, medio, monto, comprobante, created_at FROM caja_pagos WHERE cuenta_id = ANY($1::int[]) ORDER BY id', [ids]),
      ]) : [{ rows: [] }, { rows: [] }];
      const ct = await carta(pool, local);
      const movs = turno ? (await pool.query('SELECT id, tipo, detalle, medio, monto, usuario, created_at FROM caja_movimientos WHERE turno_id=$1 ORDER BY id', [turno.id])).rows : [];
      // empleados (para cargar su consumo a costo): los mismos que fichan con el DNI
      const personal = (await pool.query('SELECT id, nombre FROM caja_personal WHERE activo ORDER BY nombre').catch(() => ({ rows: [] }))).rows;
      const bebidas = await idsBebida(pool);
      // mozos del local: los de Configuración más los usuarios mozo con nombre propio (no los usuarios compartidos tipo "Mozos ...")
      const usMozo = (await pool.query("SELECT nombre FROM caja_usuarios WHERE local=$1 AND rol='mozo' AND activo ORDER BY nombre", [local])).rows
        .map((u) => u.nombre).filter((nm) => !/^mozos?(\s|$)/i.test(nm));
      const mozosLocal = [...new Set([MOZO_DEFECTO, ...mozosDe(cfg, local), ...usMozo])];
      res.json({
        usuario: req.caja, local, medios: MEDIOS, mediosCupon: MEDIOS_CUPON, operaciones: OPERACIONES, motivos: MOTIVOS_ANULACION, billetes: BILLETES,
        sync: h.syncEstado ? h.syncEstado() : null, impresion: await estadoImpresion(local), soloLectura: !MODO_LOCAL && (cfg.modo_local || []).includes(local),
        puedeNC: req.caja.rol !== 'mozo' && (!MODO_LOCAL || esPrincipal(req)),
        arca: req.caja.rol === 'mozo' || (MODO_LOCAL && !esPrincipal(req)) ? { activo: false } : await facturas.estadoCaja(local),
        turnos: (cfg.turnos || {})[local] || [], socios: cfg.socios || [], personal, mozos: mozosLocal, cambioSugerido: num(cfg.cambio_sugerido), servicioUnit: srvUnit,
        turno: turno && { id: turno.id, numero: turno.numero, franja: turno.franja, abierto_por: turno.abierto_por, abierto_at: turno.abierto_at, cambio_inicial: num(turno.cambio_inicial) },
        ultimoCierre: ultimo.rows[0] ? { numero: ultimo.rows[0].numero, franja: ultimo.rows[0].franja, por: ultimo.rows[0].cerrado_por, cambio: num(ultimo.rows[0].cambio_deja) } : null,
        mesas: mesas.rows.map((m) => ({ ...m, x: num(m.x), y: num(m.y), w: num(m.w), h: num(m.h) })),
        cuentas: cuentas.rows.map((c) => {
          const its = items.rows.filter((i) => i.cuenta_id === c.id);
          const pgs = pagos.rows.filter((p) => p.cuenta_id === c.id);
          return {
            id: c.id, mesa_id: c.mesa_id, numero: c.numero, precuenta: c.precuenta, cubiertos: c.cubiertos,
            desc_vinos: num(c.desc_vinos), desc_resto: num(c.desc_resto), desc_total: num(c.desc_total), mozo: c.mozo || null, alias: c.alias || null,
            items: its.filter((i) => !i.anulado_at).map((i) => ({ id: i.id, tipo: i.tipo, ref_id: i.ref_id, nombre: i.nombre, precio: num(i.precio), destino: i.destino, cantidad: i.cantidad, nota: i.nota, enviado: !!i.enviado_at })),
            pagos: pgs.map((p) => ({ medio: p.medio, monto: num(p.monto) })),
            pagado: pgs.reduce((a, p) => a + num(p.monto), 0),
            nc_motivo: c.nc_motivo || null, solo_bebida: soloBebida(its, bebidas),
            ...totales(c, its, srvUnit),
          };
        }),
        carta: req.caja.rol === 'admin' ? ct : sinCostos(ct),
        movimientos: req.caja.rol === 'mozo' ? [] : movs.map((m) => ({ ...m, monto: num(m.monto), signo: (OPERACIONES[m.tipo] || { signo: 1 }).signo, nombre: m.tipo === 'cambio' ? 'Cambio inicial' : (OPERACIONES[m.tipo] || {}).nombre })),
      });
    } catch (err) { err500(res, err, 'Error al cargar la caja'); }
  });

  // ---------- turnos ----------
  app.post('/api/caja/turnos/abrir', requireCaja, soloEncargado, async (req, res) => {
    const { local, nombre } = req.caja;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      if (await turnoAbierto(client, local)) throw fallo(409, 'Ya hay un turno abierto en este local');
      const cfg = await config();
      const franjas = ((cfg.turnos || {})[local] || []).map((t) => t.nombre);
      const franja = franjas.includes(req.body.franja) ? req.body.franja : franjas[0] || 'Único';
      const ult = (await client.query("SELECT numero, cambio_deja FROM caja_turnos WHERE local=$1 ORDER BY numero DESC LIMIT 1", [local])).rows[0];
      const numero = ult ? ult.numero + 1 : 1;
      const cambio = ult ? num(ult.cambio_deja) : 0;
      const t = (await client.query('INSERT INTO caja_turnos (local, numero, franja, abierto_por, cambio_inicial) VALUES ($1,$2,$3,$4,$5) RETURNING *',
        [local, numero, franja, nombre, cambio])).rows[0];
      await client.query("INSERT INTO caja_movimientos (turno_id, tipo, detalle, medio, monto, usuario) VALUES ($1,'cambio',$2,'Efectivo',$3,$4)",
        [t.id, ult ? 'Automático · cierre del turno #' + ult.numero : 'Primer turno', cambio, nombre]);
      // las mesas que pasaron del turno anterior quedan en este turno
      await client.query("UPDATE caja_cuentas SET turno_id=$1 WHERE local=$2 AND estado='abierta'", [t.id, local]);
      await client.query('COMMIT');
      res.json({ ok: true, turno: { id: t.id, numero, franja, cambio_inicial: cambio } });
    } catch (err) { await client.query('ROLLBACK'); err500(res, err, 'Error al abrir el turno'); } finally { client.release(); }
  });

  async function cuentaDeLocal(db, id, local, lock) {
    const c = (await db.query(`SELECT * FROM caja_cuentas WHERE id=$1 AND local=$2${lock ? ' FOR UPDATE' : ''}`, [id, local])).rows[0];
    if (!c) throw fallo(404, 'Mesa no encontrada');
    if (c.estado !== 'abierta') throw fallo(409, 'Esa mesa ya está cerrada');
    return c;
  }
  async function exigeTurno(db, local) {
    const t = await turnoAbierto(db, local);
    if (!t) throw fallo(409, 'No hay un turno abierto');
    return t;
  }

  // abre la cuenta de una mesa (si ya tiene una abierta, devuelve esa)
  app.post('/api/caja/cuentas', requireCaja, async (req, res) => {
    const { local } = req.caja;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const t = await exigeTurno(client, local);
      const mesa = (await client.query('SELECT id FROM caja_mesas WHERE id=$1 AND local=$2', [req.body.mesa_id, local])).rows[0];
      if (!mesa) throw fallo(404, 'Mesa no encontrada');
      let c = (await client.query("SELECT * FROM caja_cuentas WHERE mesa_id=$1 AND estado='abierta' FOR UPDATE", [mesa.id])).rows[0];
      if (!c) {
        const n = (await client.query("SELECT COALESCE(MAX(numero),1000)+1 AS n FROM caja_cuentas WHERE local=$1", [local])).rows[0].n;
        c = (await client.query('INSERT INTO caja_cuentas (local, mesa_id, numero, turno_id, mozo) VALUES ($1,$2,$3,$4,$5) RETURNING *', [local, mesa.id, n, t.id, esMesaCopa(mesa.id) ? null : MOZO_DEFECTO])).rows[0];
      }
      await client.query('COMMIT');
      res.json({ ok: true, cuenta_id: c.id });
    } catch (err) { await client.query('ROLLBACK'); err500(res, err, 'Error al abrir la mesa'); } finally { client.release(); }
  });

  // nombre de la mesa con el número que le puso el mozo (mesas de afuera)
  const nombreMesa = (mesaNombre, alias) => mesaNombre + (alias ? ' · Mesa ' + alias : '');
  // el encargado abre una mesa con otro número o nombre (cuando cambia la disposición del salón)
  app.post('/api/caja/mesas', requireCaja, soloEncargado, async (req, res) => {
    const { local } = req.caja;
    let nombre = String((req.body || {}).nombre || '').trim().slice(0, 30);
    if (!nombre) return res.status(400).json({ error: 'Escribí el número o nombre de la mesa' });
    if (/^\d+[a-z]?$/i.test(nombre)) nombre = 'Mesa ' + nombre.toUpperCase();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const t = await exigeTurno(client, local);
      const sectores = (await client.query('SELECT DISTINCT sector FROM caja_mesas WHERE local=$1 AND NOT extra', [local])).rows.map((r) => r.sector);
      const sector = sectores.includes(req.body.sector) ? req.body.sector : sectores[0];
      const dup = (await client.query('SELECT 1 FROM caja_mesas WHERE local=$1 AND activa AND lower(nombre)=lower($2)', [local, nombre])).rows[0];
      if (dup) throw fallo(409, 'Ya hay una mesa abierta con ese nombre');
      const id = (local === 'Pichincha' ? 'P' : 'W') + '-X' + Date.now().toString(36).toUpperCase();
      await client.query(`INSERT INTO caja_mesas (id, local, sector, corto, nombre, lugares, extra, activa) VALUES ($1,$2,$3,$4,$5,$6,true,true)`,
        [id, local, sector, nombre.replace(/^Mesa\s+/i, ''), nombre, Math.max(0, Math.round(num(req.body.lugares))) || 2]);
      const n = (await client.query("SELECT COALESCE(MAX(numero),1000)+1 AS n FROM caja_cuentas WHERE local=$1", [local])).rows[0].n;
      const c = (await client.query('INSERT INTO caja_cuentas (local, mesa_id, numero, turno_id, mozo) VALUES ($1,$2,$3,$4,$5) RETURNING id', [local, id, n, t.id, MOZO_DEFECTO])).rows[0];
      await client.query('COMMIT');
      res.json({ ok: true, mesa_id: id, cuenta_id: c.id, nombre });
    } catch (err) { await client.query('ROLLBACK'); err500(res, err, 'Error al abrir la mesa'); } finally { client.release(); }
  });

  // agrega un ítem: { tipo: 'producto'|'vino_botella'|'vino_copa', ref_id, cantidad, nota }
  app.post('/api/caja/cuentas/:id/items', requireCaja, async (req, res) => {
    const { local, nombre: usuario } = req.caja;
    const { tipo, ref_id, nota } = req.body || {};
    const cantidad = Math.max(1, Math.round(num(req.body.cantidad) || 1));
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await exigeTurno(client, local);
      const c = await cuentaDeLocal(client, req.params.id, local, true);
      const copa = esMesaCopa(c.mesa_id);
      if (copa && tipo !== 'vino_botella') throw fallo(400, 'En Vino por copa solo se cargan botellas de vino');
      if (tipo === 'vino_copa') throw fallo(400, 'La copa se carga como "Copa de vino 7000" o "Copa de vino 8000"');
      let item;
      if (tipo === 'producto') {
        const p = (await client.query('SELECT * FROM caja_productos WHERE id=$1 AND activo AND (local IS NULL OR local=$2)', [ref_id, local])).rows[0];
        if (!p) throw fallo(404, 'Producto no disponible');
        // en la caja va solo el nombre del producto (la descripción de la carta no hace falta)
        item = { nombre: p.nombre, categoria: p.categoria, precio: p.precio, costo: p.costo, destino: p.destino };
      } else if (tipo === 'vino_botella' || tipo === 'vino_copa') {
        const ct = await carta(client, local);
        const v = ct.vinos.find((x) => x.id === Number(ref_id));
        if (!v) throw fallo(404, 'Ese vino no está en la carta de este local');
        if (tipo === 'vino_botella') {
          // las botellas ya pedidas en mesas abiertas y todavía no enviadas también cuentan
          const ped = (await client.query(`SELECT COALESCE(SUM(i.cantidad),0) AS n FROM caja_items i JOIN caja_cuentas cc ON cc.id=i.cuenta_id
            WHERE cc.local=$1 AND cc.estado='abierta' AND i.tipo='vino_botella' AND i.ref_id=$2 AND i.enviado_at IS NULL AND i.anulado_at IS NULL`, [local, v.id])).rows[0].n;
          if (!v.botella_ok || v.stock - num(ped) < cantidad) throw fallo(409, `No quedan botellas de ${v.nombre}`);
        } else if (!v.copa_ok) throw fallo(409, `No hay ${v.nombre} para servir por copa`);
        const conCepa = v.varietal && !norm(v.nombre).includes(norm(v.varietal)) ? v.nombre + ' ' + v.varietal : v.nombre;
        item = { nombre: conCepa + (tipo === 'vino_copa' ? ' · Copa' : ' · Botella'), categoria: tipo === 'vino_copa' ? 'Vinos por copa' : 'Botellas',
          precio: tipo === 'vino_copa' ? v.precio_copa : v.precio_botella, costo: tipo === 'vino_copa' ? v.costo / (v.copas_por_botella || 5) : v.costo, destino: 'barra' };
      } else throw fallo(400, 'Tipo de ítem inválido');
      if (copa) { item.precio = 0; item.nombre = item.nombre.replace(/ · Botella$/, ' · Botella para copas'); }
      const notaT = String(nota || '').trim() || null;
      // si ya hay una línea igual sin enviar y sin nota, se suma
      const igual = notaT ? null : (await client.query(
        'SELECT id FROM caja_items WHERE cuenta_id=$1 AND tipo=$2 AND ref_id=$3 AND enviado_at IS NULL AND anulado_at IS NULL AND nota IS NULL LIMIT 1',
        [c.id, tipo, ref_id])).rows[0];
      if (igual) await client.query('UPDATE caja_items SET cantidad=cantidad+$1 WHERE id=$2', [cantidad, igual.id]);
      else await client.query(`INSERT INTO caja_items (cuenta_id, tipo, ref_id, nombre, categoria, precio, costo_unit, destino, cantidad, nota, cargado_por)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`, [c.id, tipo, ref_id, item.nombre, item.categoria, item.precio, item.costo, item.destino, cantidad, notaT, usuario]);
      await client.query('UPDATE caja_cuentas SET precuenta=false WHERE id=$1', [c.id]);
      await client.query('COMMIT');
      res.json({ ok: true });
    } catch (err) { await client.query('ROLLBACK'); err500(res, err, 'Error al cargar el producto'); } finally { client.release(); }
  });

  // cambia cantidad o nota de un ítem que todavía no se envió (cantidad 0 = se borra)
  app.patch('/api/caja/items/:id', requireCaja, async (req, res) => {
    const { local } = req.caja;
    try {
      const it = (await pool.query(`SELECT i.* FROM caja_items i JOIN caja_cuentas c ON c.id=i.cuenta_id
        WHERE i.id=$1 AND c.local=$2 AND c.estado='abierta' AND i.anulado_at IS NULL`, [req.params.id, local])).rows[0];
      if (!it) return res.status(404).json({ error: 'Ítem no encontrado' });
      if ('nota' in req.body) await pool.query('UPDATE caja_items SET nota=$1 WHERE id=$2 AND enviado_at IS NULL', [String(req.body.nota || '').trim() || null, it.id]);
      if ('cantidad' in req.body) {
        if (it.enviado_at) return res.status(409).json({ error: 'Ya se envió: para sacarlo hay que anularlo' });
        const n = Math.round(num(req.body.cantidad));
        if (n <= 0) await pool.query('DELETE FROM caja_items WHERE id=$1', [it.id]);
        else await pool.query('UPDATE caja_items SET cantidad=$1 WHERE id=$2', [n, it.id]);
      }
      res.json({ ok: true });
    } catch (err) { err500(res, err, 'Error al modificar el ítem'); }
  });

  // anula un ítem ya enviado: sale de la cuenta, queda registrado y no vuelve al stock (ya se preparó)
  app.post('/api/caja/items/:id/anular', requireCaja, soloEncargado, async (req, res) => {
    const { local, nombre } = req.caja;
    const motivo = MOTIVOS_ANULACION.includes(req.body.motivo) ? req.body.motivo : null;
    if (!motivo) return res.status(400).json({ error: 'Elegí el motivo' });
    try {
      const t = await exigeTurno(pool, local);
      // queda registrado quién, cuándo y en qué mesa (para el reporte de cierre a los socios)
      const r = await pool.query(`UPDATE caja_items i SET anulado_at=now(), anulado_motivo=$1, anulado_por=$2, anulado_turno_id=$3,
          anulado_mesa=(SELECT m.nombre FROM caja_mesas m WHERE m.id=c.mesa_id) || COALESCE(' · Mesa ' || c.alias, '')
        FROM caja_cuentas c WHERE c.id=i.cuenta_id AND i.id=$4 AND c.local=$5 AND c.estado='abierta' AND i.enviado_at IS NOT NULL AND i.anulado_at IS NULL
        RETURNING i.nombre, i.cantidad`, [motivo, nombre, t.id, req.params.id, local]);
      if (!r.rows[0]) return res.status(404).json({ error: 'Ítem no encontrado' });
      res.json({ ok: true });
    } catch (err) { err500(res, err, 'Error al anular'); }
  });

  // envía a barra y cocina lo que falta enviar: descuenta stock de vinos y deja las comandas para imprimir
  app.post('/api/caja/cuentas/:id/enviar', requireCaja, async (req, res) => {
    const { local, nombre: usuario } = req.caja;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await exigeTurno(client, local);
      const c = await cuentaDeLocal(client, req.params.id, local, true);
      const m0 = (await client.query('SELECT nombre FROM caja_mesas WHERE id=$1', [c.mesa_id])).rows[0] || { nombre: c.mesa_id };
      const mesa = { nombre: nombreMesa(m0.nombre, c.alias) };
      const its = (await client.query('SELECT * FROM caja_items WHERE cuenta_id=$1 AND enviado_at IS NULL AND anulado_at IS NULL ORDER BY id', [c.id])).rows;
      if (!its.length) throw fallo(400, 'No hay nada para enviar');
      const fecha = hoyAR(), nota = `Caja · ${mesa.nombre} · comanda #${c.numero}`;
      for (const it of its) {
        if (it.tipo === 'vino_botella') {
          const v = (await client.query('SELECT costo, precio_botella FROM vinos WHERE id=$1', [it.ref_id])).rows[0] || {};
          const copa = esMesaCopa(c.mesa_id);
          await client.query(`INSERT INTO vino_movimientos (vino_id, local, tipo, cantidad, costo_unit, precio_unit, fecha, nota, usuario)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [it.ref_id, local, copa ? 'copa' : 'venta', -it.cantidad, num(v.costo), copa ? 0 : num(it.precio), fecha,
            (copa ? 'Abierta para copas · ' : '') + nota, 'caja: ' + usuario]);
        } else if (it.tipo === 'vino_copa') {
          // cada copa sale de la botella abierta; si no queda, se abre otra y se descuenta del stock
          const v = (await client.query('SELECT costo, precio_copa, copas_por_botella FROM vinos WHERE id=$1', [it.ref_id])).rows[0] || {};
          const cpb = Math.max(1, Math.round(num(v.copas_por_botella) || 5));
          await client.query('INSERT INTO caja_copas_abiertas (local, vino_id, copas) VALUES ($1,$2,0) ON CONFLICT DO NOTHING', [local, it.ref_id]);
          let quedan = (await client.query('SELECT copas FROM caja_copas_abiertas WHERE local=$1 AND vino_id=$2 FOR UPDATE', [local, it.ref_id])).rows[0].copas;
          let abiertas = 0;
          for (let k = 0; k < it.cantidad; k++) { if (quedan <= 0) { quedan += cpb; abiertas++; } quedan--; }
          await client.query('UPDATE caja_copas_abiertas SET copas=$1 WHERE local=$2 AND vino_id=$3', [quedan, local, it.ref_id]);
          if (abiertas) await client.query(`INSERT INTO vino_movimientos (vino_id, local, tipo, cantidad, costo_unit, precio_unit, fecha, nota, usuario)
            VALUES ($1,$2,'copa',$3,$4,$5,$6,$7,$8)`, [it.ref_id, local, -abiertas, num(v.costo), num(v.precio_copa) * cpb, fecha, 'Abierta para copas · ' + nota, 'caja: ' + usuario]);
        }
      }
      await client.query('UPDATE caja_items SET enviado_at=now() WHERE id = ANY($1::int[])', [its.map((i) => i.id)]);
      // Vino por copa no se cobra: la carga queda cerrada en el turno (no frena el cierre)
      if (esMesaCopa(c.mesa_id)) {
        const t = await turnoAbierto(client, local);
        await client.query("UPDATE caja_cuentas SET estado='copa', cerrada_at=now(), cerrada_turno_id=$1, cerrada_por=$2 WHERE id=$3", [t.id, usuario, c.id]);
      }
      // productos que además piden algo a cocina (ej.: desayuno Vinito → huevos revueltos)
      const extras = new Map();
      const idsProd = its.filter((i) => i.tipo === 'producto').map((i) => i.ref_id);
      if (idsProd.length) {
        for (const r of (await client.query("SELECT id, extra_cocina FROM caja_productos WHERE id = ANY($1::int[]) AND COALESCE(extra_cocina,'') <> ''", [idsProd])).rows) extras.set(r.id, r.extra_cocina);
      }
      for (const destino of ['barra', 'cocina']) {
        const lineas = its.filter((i) => i.destino === destino).map((i) => ({ cantidad: i.cantidad, nombre: i.nombre, nota: i.nota }));
        if (destino === 'cocina') {
          for (const i of its) if (i.tipo === 'producto' && extras.has(i.ref_id)) lineas.push({ cantidad: i.cantidad, nombre: extras.get(i.ref_id), nota: 'Para ' + i.nombre + (i.nota ? ' · ' + i.nota : '') });
        }
        if (lineas.length) await imprimir(client, local, destino, c.id, { tipo: 'comanda', mesa: mesa.nombre, comanda: c.numero, mozo: c.mozo || usuario, lineas });
      }
      await client.query('COMMIT');
      const n = (d) => its.filter((i) => i.destino === d).reduce((a, i) => a + i.cantidad, 0);
      res.json({ ok: true, comanda: c.numero, barra: n('barra'), cocina: n('cocina'), notas: its.filter((i) => i.nota).length });
    } catch (err) { await client.query('ROLLBACK'); err500(res, err, 'Error al enviar la comanda'); } finally { client.release(); }
  });

  // cubiertos, descuentos y precuenta
  app.patch('/api/caja/cuentas/:id', requireCaja, async (req, res) => {
    const { local } = req.caja;
    try {
      const c = await cuentaDeLocal(pool, req.params.id, local);
      const b = req.body || {};
      if (req.caja.rol === 'mozo' && ['desc_vinos', 'desc_resto', 'desc_total', 'precuenta', 'mozo'].some((k) => k in b)) throw fallo(403, 'Esto lo hace el encargado desde la caja principal');
      if ('mozo' in b) await pool.query('UPDATE caja_cuentas SET mozo=$1 WHERE id=$2', [String(b.mozo || '').trim().slice(0, 40) || null, c.id]);
      // número de mesa que pone el mozo en las mesas de afuera
      if ('alias' in b) await pool.query('UPDATE caja_cuentas SET alias=$1 WHERE id=$2', [String(b.alias || '').trim().replace(/^mesa\s+/i, '').slice(0, 12) || null, c.id]);
      const desc = (v) => Math.min(100, Math.max(0, num(v)));
      const upd = (await pool.query('UPDATE caja_cuentas SET cubiertos=$1, desc_vinos=$2, desc_resto=$3, desc_total=$4, precuenta=$5 WHERE id=$6 RETURNING *', [
        'cubiertos' in b ? Math.max(0, Math.round(num(b.cubiertos))) : c.cubiertos,
        'desc_vinos' in b ? desc(b.desc_vinos) : c.desc_vinos,
        'desc_resto' in b ? desc(b.desc_resto) : c.desc_resto,
        'desc_total' in b ? desc(b.desc_total) : c.desc_total,
        'precuenta' in b ? !!b.precuenta : c.precuenta, c.id])).rows[0];
      if (b.precuenta) await imprimirCuenta(pool, upd, 'precuenta', req.caja.nombre);
      res.json({ ok: true });
    } catch (err) { err500(res, err, 'Error al guardar'); }
  });

  // mesas cerradas del turno y facturación al momento (solo el encargado; sin costos)
  app.get('/api/caja/turno/resumen', requireCaja, soloEncargado, async (req, res) => {
    const { local } = req.caja;
    try {
      const t = (await pool.query("SELECT * FROM caja_turnos WHERE local=$1 AND estado='abierto'", [local])).rows[0];
      if (!t) return res.json({ turno: null, cerradas: [], abiertas: { mesas: 0, total: 0 }, medios: {}, cobrado: 0 });
      const cfg = await config();
      const srvUnit = servicioUnit(cfg, t.franja);
      const cs = (await pool.query(`SELECT * FROM caja_cuentas WHERE local=$1 AND (
          (cerrada_turno_id=$2 AND estado IN ('cobrada','interna')) OR estado='abierta') ORDER BY cerrada_at DESC NULLS LAST, id`, [local, t.id])).rows
        .filter((c) => !esMesaCopa(c.mesa_id));
      const ids = cs.map((c) => c.id);
      const its = ids.length ? (await pool.query('SELECT * FROM caja_items WHERE cuenta_id = ANY($1::int[])', [ids])).rows : [];
      const pgs = ids.length ? (await pool.query('SELECT cuenta_id, medio, monto, created_at FROM caja_pagos WHERE cuenta_id = ANY($1::int[]) ORDER BY id', [ids])).rows : [];
      const cerradas = [], abiertas = { mesas: 0, total: 0, pagado: 0 };
      const fact = await facturas.facturasDe(cs.filter((c) => c.estado === 'cobrada').map((c) => c.id));
      for (const c of cs) {
        const tot = totales(c, its.filter((i) => i.cuenta_id === c.id), c.estado === 'abierta' ? srvUnit : num(c.servicio_unit || srvUnit));
        const pagos = pgs.filter((p) => p.cuenta_id === c.id).map((p) => ({ medio: p.medio, monto: num(p.monto) }));
        if (c.estado === 'abierta') {
          if (!pagos.length && !its.some((i) => i.cuenta_id === c.id && !i.anulado_at) && !esMesaCopa(c.mesa_id)) continue; // mesa abierta sin nada cargado
          abiertas.mesas++; abiertas.total += tot.total; abiertas.pagado += pagos.reduce((a, p) => a + p.monto, 0);
        } else {
          cerradas.push({ id: c.id, mesa_id: c.mesa_id, alias: c.alias, mozo: c.mozo || null, cubiertos: c.cubiertos || 0,
            total: c.estado === 'interna' ? 0 : pagos.reduce((a, p) => a + p.monto, 0), pagos,
            interno: c.estado === 'interna' ? (c.interno_persona || 'Consumo interno') : null, nc: tot.nc_monto || 0, cerrada_at: c.cerrada_at, cerrada_por: c.cerrada_por, factura: fact.get(c.id) || null, facturable: c.estado === 'cobrada' });
        }
      }
      // lo cobrado en el turno, por medio (incluye pagos parciales de mesas todavía abiertas)
      const porMedio = (await pool.query('SELECT medio, SUM(monto) AS monto FROM caja_pagos WHERE turno_id=$1 GROUP BY medio', [t.id])).rows;
      const medios = Object.fromEntries(porMedio.map((r) => [r.medio, num(r.monto)]));
      res.json({ turno: { numero: t.numero, franja: t.franja, abierto_at: t.abierto_at }, cerradas, abiertas,
        medios, cobrado: porMedio.reduce((a, r) => a + num(r.monto), 0) });
    } catch (err) { err500(res, err, 'Error al cargar el resumen'); }
  });

  // nota de crédito de la mesa: solo el encargado, en la PC principal, y siempre con el motivo. Monto 0 la saca
  app.post('/api/caja/cuentas/:id/nota-credito', requireCaja, soloEncargado, async (req, res) => {
    const { local, nombre } = req.caja;
    if (MODO_LOCAL && !esPrincipal(req)) return res.status(403).json({ error: 'La nota de crédito se hace en la PC principal' });
    const b = req.body || {};
    const monto = Math.round(num(b.monto));
    const motivo = String(b.motivo || '').trim().slice(0, 200);
    if (monto < 0) return res.status(400).json({ error: 'Revisá el monto' });
    if (monto > 0 && motivo.length < 5) return res.status(400).json({ error: 'Escribí por qué se hace la nota de crédito' });
    try {
      const c = await cuentaDeLocal(pool, req.params.id, local);
      if (esMesaCopa(c.mesa_id)) throw fallo(400, 'Vino por copa no lleva nota de crédito');
      const pag = (await pool.query('SELECT COUNT(*)::int AS n FROM caja_pagos WHERE cuenta_id=$1', [c.id])).rows[0].n;
      if (pag) throw fallo(409, 'La mesa ya tiene pagos: la nota de crédito se hace antes de cobrar');
      if (monto > 0) await pool.query('UPDATE caja_cuentas SET nc_monto=$1, nc_motivo=$2, nc_por=$3, nc_at=now() WHERE id=$4', [monto, motivo, nombre, c.id]);
      else await pool.query('UPDATE caja_cuentas SET nc_monto=0, nc_motivo=NULL, nc_por=NULL, nc_at=NULL WHERE id=$1', [c.id]);
      res.json({ ok: true });
    } catch (err) { err500(res, err, 'Error al guardar la nota de crédito'); }
  });

  // mueve la cuenta a otra mesa; si la mesa de destino está ocupada, se unen
  app.post('/api/caja/cuentas/:id/mover', requireCaja, soloEncargado, async (req, res) => {
    const { local } = req.caja;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const c = await cuentaDeLocal(client, req.params.id, local, true);
      const pag = (await client.query('SELECT COUNT(*)::int AS n FROM caja_pagos WHERE cuenta_id=$1', [c.id])).rows[0].n;
      if (pag) throw fallo(409, 'No se puede mover una mesa que ya tiene pagos parciales');
      if (num(c.nc_monto) > 0) throw fallo(409, 'Sacá la nota de crédito antes de mover la mesa');
      const destino = (await client.query('SELECT id, nombre FROM caja_mesas WHERE id=$1 AND local=$2', [req.body.mesa_id, local])).rows[0];
      if (!destino || destino.id === c.mesa_id) throw fallo(400, 'Elegí otra mesa');
      if (esMesaCopa(c.mesa_id) || esMesaCopa(destino.id)) throw fallo(400, 'Vino por copa no se mueve ni se une con otras mesas');
      const otra = (await client.query("SELECT * FROM caja_cuentas WHERE mesa_id=$1 AND estado='abierta' FOR UPDATE", [destino.id])).rows[0];
      if (otra) {
        const pag2 = (await client.query('SELECT COUNT(*)::int AS n FROM caja_pagos WHERE cuenta_id=$1', [otra.id])).rows[0].n;
        if (pag2) throw fallo(409, 'La mesa de destino ya tiene pagos parciales');
        await client.query('UPDATE caja_items SET cuenta_id=$1 WHERE cuenta_id=$2', [otra.id, c.id]);
        await client.query('UPDATE caja_cuentas SET cubiertos=cubiertos+$1, precuenta=false, mozo=COALESCE(mozo, $3) WHERE id=$2', [c.cubiertos, otra.id, c.mozo]);
        await client.query("UPDATE caja_cuentas SET estado='unida', cerrada_at=now() WHERE id=$1", [c.id]);
      } else {
        await client.query('UPDATE caja_cuentas SET mesa_id=$1 WHERE id=$2', [destino.id, c.id]);
      }
      await client.query('COMMIT');
      res.json({ ok: true, unida: !!otra, mesa_id: destino.id });
    } catch (err) { await client.query('ROLLBACK'); err500(res, err, 'Error al mover la mesa'); } finally { client.release(); }
  });

  // cobra la cuenta o una parte: { medio, partes, comprobante, cuit, cubiertos }
  app.post('/api/caja/cuentas/:id/pagar', requireCaja, soloEncargado, async (req, res) => {
    const { local, nombre } = req.caja;
    const b = req.body || {};
    // en una sola operación pueden venir varios pagos (efectivo + tarjeta, etc.)
    const lineas = (Array.isArray(b.pagos) && b.pagos.length ? b.pagos : [{ medio: b.medio, monto: b.monto, cupon: b.cupon }])
      .map((x) => ({ medio: x.medio, monto: Math.round(num(x.monto)), cupon: String(x.cupon || '').trim().slice(0, 40) }));
    if (lineas.length > 10) return res.status(400).json({ error: 'Demasiados pagos' });
    for (const l of lineas) {
      if (!MEDIOS.includes(l.medio)) return res.status(400).json({ error: 'Elegí el medio de pago' });
      if (MEDIOS_CUPON.includes(l.medio) && !l.cupon) return res.status(400).json({ error: `Cargá el número de cupón (${l.medio})` });
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const t = await exigeTurno(client, local);
      const c = await cuentaDeLocal(client, req.params.id, local, true);
      if (esMesaCopa(c.mesa_id)) throw fallo(400, 'Vino por copa no se cobra: enviá la comanda y queda registrado');
      const its = (await client.query('SELECT * FROM caja_items WHERE cuenta_id=$1', [c.id])).rows;
      if (its.some((i) => !i.enviado_at && !i.anulado_at)) throw fallo(409, 'Hay productos sin enviar a barra o cocina');
      const cubiertos = Math.max(0, Math.round(num(b.cubiertos)));
      // el encargado puede cerrar sin cubiertos (sin servicio de mesa)
      if (cubiertos !== c.cubiertos) await client.query('UPDATE caja_cuentas SET cubiertos=$1 WHERE id=$2', [cubiertos, c.id]);
      c.cubiertos = cubiertos;
      const tot = totales(c, its, servicioUnit(await config(), t.franja));
      const pagos = (await client.query('SELECT monto FROM caja_pagos WHERE cuenta_id=$1', [c.id])).rows;
      const pagado = pagos.reduce((a, p) => a + num(p.monto), 0);
      const resta = tot.total - pagado;
      if (resta <= 0) throw fallo(409, 'La mesa ya está pagada');
      // un pago sin monto paga lo que falta
      if (lineas.length === 1 && !(lineas[0].monto > 0)) lineas[0].monto = resta;
      if (lineas.some((l) => !(l.monto > 0))) throw fallo(400, 'Revisá los montos de los pagos');
      const monto = lineas.reduce((a, l) => a + l.monto, 0);
      if (monto > resta) throw fallo(400, `Los pagos suman más de lo que falta cobrar (${resta.toLocaleString('es-AR')})`);
      const k = pagos.length + lineas.length, partes = k;
      const cfg = await config();
      for (const l of lineas) {
        await client.query('INSERT INTO caja_pagos (cuenta_id, turno_id, medio, monto, comision_pct, comprobante, cuit, usuario, cupon) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)',
          [c.id, t.id, l.medio, l.monto, MEDIOS_TARJETA.includes(l.medio) ? num(cfg.comision_tarjeta) : 0, b.comprobante === 'A' ? 'A' : 'B', b.comprobante === 'A' ? String(b.cuit || '').trim() || null : null, nombre, MEDIOS_CUPON.includes(l.medio) ? l.cupon : null]);
      }
      const cerrada = pagado + monto >= tot.total;
      if (cerrada) {
        await client.query("UPDATE caja_cuentas SET estado='cobrada', cerrada_at=now(), cerrada_turno_id=$1, cerrada_por=$2 WHERE id=$3", [t.id, nombre, c.id]);
        const pgs = (await client.query('SELECT medio, monto, cupon FROM caja_pagos WHERE cuenta_id=$1 ORDER BY id', [c.id])).rows;
        await imprimirCuenta(client, { ...c, cubiertos }, 'cierre_mesa', nombre, { pagos: pgs.map((p) => ({ medio: p.cupon ? `${p.medio} · cupón ${p.cupon}` : p.medio, monto: num(p.monto) })) });
      }
      await client.query('COMMIT');
      res.json({ ok: true, monto, cerrada, parte: k, partes, total: tot.total, falta: Math.max(0, tot.total - pagado - monto) });
    } catch (err) { await client.query('ROLLBACK'); err500(res, err, 'Error al cobrar'); } finally { client.release(); }
  });

  // consumo interno de un socio o empleado: no suma ventas ni entra a la caja
  app.post('/api/caja/cuentas/:id/interno', requireCaja, soloEncargado, async (req, res) => {
    const { local, nombre } = req.caja;
    const { persona, tipo } = req.body || {};
    if (!persona || !['Socio', 'Empleado'].includes(tipo)) return res.status(400).json({ error: 'Elegí quién consume' });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const t = await exigeTurno(client, local);
      const c = await cuentaDeLocal(client, req.params.id, local, true);
      if (esMesaCopa(c.mesa_id)) throw fallo(400, 'Vino por copa no se cobra: enviá la comanda y queda registrado');
      const its = (await client.query('SELECT * FROM caja_items WHERE cuenta_id=$1 AND anulado_at IS NULL', [c.id])).rows;
      if (its.some((i) => !i.enviado_at)) throw fallo(409, 'Hay productos sin enviar a barra o cocina');
      const pag = (await client.query('SELECT COUNT(*)::int AS n FROM caja_pagos WHERE cuenta_id=$1', [c.id])).rows[0].n;
      if (pag) throw fallo(409, 'La mesa ya tiene pagos');
      await client.query("UPDATE caja_cuentas SET estado='interna', interno_persona=$1, interno_tipo=$2, cerrada_at=now(), cerrada_turno_id=$3, cerrada_por=$4 WHERE id=$5",
        [String(persona).trim(), tipo, t.id, nombre, c.id]);
      await client.query('COMMIT');
      res.json({ ok: true, carta: its.reduce((a, i) => a + num(i.precio) * i.cantidad, 0) });
    } catch (err) { await client.query('ROLLBACK'); err500(res, err, 'Error al registrar el consumo'); } finally { client.release(); }
  });

  // operaciones de caja
  app.post('/api/caja/movimientos', requireCaja, soloEncargado, async (req, res) => {
    const { local, nombre } = req.caja;
    const b = req.body || {};
    if (!OPERACIONES[b.tipo]) return res.status(400).json({ error: 'Operación inválida' });
    const monto = plataN(b.monto);
    if (monto <= 0) return res.status(400).json({ error: 'Ingresá un monto mayor a cero' });
    try {
      const t = await exigeTurno(pool, local);
      // los movimientos de caja son solo en efectivo
      const medio = 'Efectivo', detalle = String(b.detalle || '').trim() || null;
      // lo que sale de la caja dice a quién se le paga: el ticket lo firma quien recibe la plata
      const destinatario = String(b.destinatario || '').trim().slice(0, 80) || null;
      if (OPERACIONES[b.tipo].signo < 0 && !destinatario) throw fallo(400, 'Indicá a quién se le paga');
      await pool.query('INSERT INTO caja_movimientos (turno_id, tipo, detalle, medio, monto, usuario, destinatario) VALUES ($1,$2,$3,$4,$5,$6,$7)',
        [t.id, b.tipo, detalle, medio, monto, nombre, destinatario]);
      const texto = [destinatario && 'Para: ' + destinatario, detalle].filter(Boolean).join(' · ') || null;
      await imprimir(pool, local, 'barra', null, { tipo: 'operacion', operacion: OPERACIONES[b.tipo].nombre, signo: OPERACIONES[b.tipo].signo, detalle: texto, destinatario, medio, monto, usuario: nombre, turno: t.numero });
      res.json({ ok: true });
    } catch (err) { err500(res, err, 'Error al registrar la operación'); }
  });

  // efectivo que debería haber: cambio + ventas en efectivo ± operaciones en efectivo
  async function efectivoEsperado(db, turnoId) {
    const v = (await db.query("SELECT COALESCE(SUM(monto),0) AS s FROM caja_pagos WHERE turno_id=$1 AND medio='Efectivo'", [turnoId])).rows[0].s;
    const ms = (await db.query("SELECT tipo, monto FROM caja_movimientos WHERE turno_id=$1 AND medio='Efectivo'", [turnoId])).rows;
    return num(v) + ms.reduce((a, m) => a + (m.tipo === 'cambio' ? 1 : (OPERACIONES[m.tipo] || { signo: 1 }).signo) * num(m.monto), 0);
  }

  // cierre del turno: el cajero solo carga el arqueo (no ve lo esperado ni la diferencia)
  app.post('/api/caja/turnos/cerrar', requireCaja, soloEncargado, async (req, res) => {
    const { local, nombre } = req.caja;
    const b = req.body || {};
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const t = await exigeTurno(client, local);
      const cfg = await config();
      const franja = ((cfg.turnos || {})[local] || []).find((x) => x.nombre === t.franja);
      // las mesas que se abrieron y quedaron sin nada cargado ($0) se cierran solas: no cuentan como abiertas
      await client.query(`UPDATE caja_cuentas c SET estado='vacia', cerrada_at=now(), cerrada_turno_id=$2, cerrada_por=$3 WHERE c.local=$1 AND c.estado='abierta' AND c.mesa_id NOT LIKE '%-COPA'
        AND NOT EXISTS (SELECT 1 FROM caja_items i WHERE i.cuenta_id=c.id AND i.anulado_at IS NULL) AND NOT EXISTS (SELECT 1 FROM caja_pagos p WHERE p.cuenta_id=c.id)`, [local, t.id, nombre]);
      const abiertas = (await client.query("SELECT c.id, m.nombre FROM caja_cuentas c LEFT JOIN caja_mesas m ON m.id=c.mesa_id WHERE c.local=$1 AND c.estado='abierta'", [local])).rows;
      if (abiertas.length && !(franja && franja.pasa_mesas)) throw fallo(409, 'Cobrá todas las mesas antes de cerrar: ' + abiertas.map((x) => x.nombre).join(', '));
      const billetes = {};
      BILLETES.forEach((d) => { const q = Math.max(0, Math.round(num((b.billetes || {})[d]))); if (q) billetes[d] = q; });
      const monedas = Math.max(0, plataN(b.monedas));
      const contado = Object.entries(billetes).reduce((a, [d, q]) => a + Number(d) * q, 0) + monedas;
      if (contado <= 0) throw fallo(400, 'Cargá el arqueo de la caja');
      const esperado = await efectivoEsperado(client, t.id);
      const deja = Math.max(0, plataN(b.cambio_deja));
      await client.query(`UPDATE caja_turnos SET estado='cerrado', cerrado_por=$1, cerrado_at=now(), billetes=$2, contado=$3, esperado=$4, cambio_deja=$5 WHERE id=$6`,
        [nombre, JSON.stringify({ ...billetes, monedas }), contado, esperado, deja, t.id]);
      await client.query('COMMIT');
      // el reporte para los socios se arma y se envía en segundo plano (el cajero no lo ve)
      // (en el servidor del local lo manda la nube cuando le llega el cierre)
      if (!MODO_LOCAL) reporteDeCierre(t.id, true).catch((e) => console.error('Reporte de cierre:', e.message));
      res.json({ ok: true, numero: t.numero });
    } catch (err) { await client.query('ROLLBACK'); err500(res, err, 'Error al cerrar el turno'); } finally { client.release(); }
  });

  // ---------- reporte de cierre para los socios ----------
  const reporteDeps = () => ({ totales, servicioUnit, config, OPERACIONES, MEDIOS_TARJETA });
  async function reporteDeCierre(turnoId, enviar) {
    const { armarReporte, enviarMail } = require('./caja-reporte');
    const r = await armarReporte(pool, turnoId, reporteDeps());
    await pool.query(`INSERT INTO caja_reportes (turno_id, asunto, html) VALUES ($1,$2,$3)
      ON CONFLICT (turno_id) DO UPDATE SET asunto=EXCLUDED.asunto, html=EXCLUDED.html`, [turnoId, r.asunto, r.html]);
    if (!enviar) return r;
    const cfg = await config();
    const para = (cfg.emails_cierre || []).filter(Boolean);
    try {
      await enviarMail({ para, asunto: r.asunto, html: r.html });
      await pool.query('UPDATE caja_reportes SET enviado_at=now(), error=NULL, destinatarios=$1 WHERE turno_id=$2', [para.join(', '), turnoId]);
    } catch (err) {
      await pool.query('UPDATE caja_reportes SET error=$1 WHERE turno_id=$2', [err.message, turnoId]);
      throw err;
    }
    return r;
  }
  app.get('/api/caja/admin/reportes', requireCajaAdmin, async (req, res) => {
    try {
      const r = await pool.query(`SELECT t.id, t.local, t.numero, t.franja, t.abierto_at, t.cerrado_at, t.cerrado_por,
          r.asunto, r.enviado_at, r.error, r.destinatarios
        FROM caja_turnos t LEFT JOIN caja_reportes r ON r.turno_id=t.id WHERE t.estado='cerrado' ORDER BY t.cerrado_at DESC LIMIT 60`);
      res.json({ reportes: r.rows, mailConfigurado: require('./caja-reporte').mailConfigurado() });
    } catch (err) { err500(res, err, 'Error al cargar los reportes'); }
  });
  // se vuelve a armar con los datos actuales y se muestra como página
  app.get('/api/caja/admin/reportes/:id/ver', requireCajaAdmin, async (req, res) => {
    try { const r = await reporteDeCierre(Number(req.params.id), false); res.type('html').send(r.html); }
    catch (err) { res.status(400).type('text').send(err.message); }
  });
  app.post('/api/caja/admin/reportes/:id/enviar', requireCajaAdmin, async (req, res) => {
    try { const r = await reporteDeCierre(Number(req.params.id), true); res.json({ ok: true, asunto: r.asunto }); }
    catch (err) { res.status(400).json({ error: err.message }); }
  });

  // ---------- impresión (etapa 2): el programa del local toma las comandas pendientes ----------
  function requireImpresora(req, res, next) {
    const tok = req.get('x-caja-token') || req.query.token;
    const esperado = process.env.CAJA_PRINT_TOKEN;
    if (!esperado || !tok || tok.length !== esperado.length || !crypto.timingSafeEqual(Buffer.from(tok), Buffer.from(esperado))) {
      return res.status(401).json({ error: 'Token de impresora inválido' });
    }
    next();
  }
  app.get('/api/caja/impresion/pendientes', requireImpresora, async (req, res) => {
    try {
      const local = LOCALES.includes(req.query.local) ? req.query.local : null;
      if (local) ultimaConsultaAgente[local] = Date.now();
      const r = await pool.query(`SELECT id, local, destino, contenido, created_at FROM caja_comandas
        WHERE impreso_at IS NULL AND ($1::text IS NULL OR local=$1) AND created_at > now() - interval '6 hours' ORDER BY id LIMIT 50`, [local]);
      res.json({ comandas: r.rows });
    } catch (err) { err500(res, err, 'Error'); }
  });
  app.post('/api/caja/impresion/:id/impresa', requireImpresora, async (req, res) => {
    try { await pool.query('UPDATE caja_comandas SET impreso_at=now() WHERE id=$1', [req.params.id]); res.json({ ok: true }); } catch (err) { err500(res, err, 'Error'); }
  });

  // ---------- carta desde la planilla de costos (hojas Tragos, Platos y Mediodia) ----------
  // Tragos → Sector 1 (barra). Platos y Mediodia → Sector 2 (cocina). Los vinos ya vienen de la hoja Vinos.
  const HOJAS_CARTA = {
    Wheelwright: [['Tragos', 'barra', 'tabla', ''], ['Platos', 'cocina', 'carta', ''], ['Mediodia', 'cocina', 'carta', 'Mediodía']],
    Pichincha: [['Bebidas', 'barra', 'tabla', ''], ['Platos', 'cocina', 'carta', '']],
  };
  // excepciones a la planilla: productos que salen por otro sector, o que además mandan algo a cocina
  const AJUSTES_CARTA = {
    Wheelwright: [
      { categoria: 'DESAYUNOS', nombre: 'CAMPESTRE', destino: 'barra' },
      { categoria: 'DESAYUNOS', nombre: 'CLASICO', destino: 'barra' },
      { categoria: 'DESAYUNOS', nombre: 'VINITO', destino: 'barra', extra_cocina: 'Huevos revueltos' },
    ],
  };
  const ajusteDe = (local, p) => (AJUSTES_CARTA[local] || []).find((a) => norm(p.categoria).includes(a.categoria) && norm(p.nombre) === a.nombre) || {};
  async function importarCarta(local = 'Wheelwright') {
    const { deTabla, deCarta } = require('./carta-planilla');
    const pl = (await pool.query("SELECT url FROM vino_planillas WHERE local=$1 AND tipo='catalogo'", [local])).rows[0];
    const id = pl && (String(pl.url || '').match(/\/d\/([a-zA-Z0-9-_]+)/) || [])[1];
    if (!id) throw new Error('No está cargada la planilla de costos de ' + local);
    const sheets = sheetsClient();
    const meta = await sheets.spreadsheets.get({ spreadsheetId: id, fields: 'sheets.properties.title' });
    const titulos = meta.data.sheets.map((x) => x.properties.title);
    const resumen = { local, hojas: {}, nuevos: 0, actualizados: 0, pausados: 0 };
    for (const [hoja, destino, formato, prefijo] of HOJAS_CARTA[local] || []) {
      const titulo = titulos.find((t) => norm(t) === norm(hoja));
      if (!titulo) { resumen.hojas[hoja] = 'no está la hoja'; continue; }
      const r = await sheets.spreadsheets.values.get({ spreadsheetId: id, range: `'${titulo.replace(/'/g, "''")}'!A:AD` });
      const filas = r.data.values || [];
      const prods = formato === 'tabla' ? deTabla(filas, destino) : deCarta(filas, destino, prefijo);
      if (!prods.length) { resumen.hojas[hoja] = 'sin productos (no se tocó nada)'; continue; }
      const origen = 'planilla:' + hoja;
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const vistos = [];
        for (const [i, p] of prods.entries()) {
          const aj = ajusteDe(local, p), dest = aj.destino || destino, extra = aj.extra_cocina || null;
          const ex = (await client.query('SELECT id FROM caja_productos WHERE local=$1 AND origen=$2 AND categoria=$3 AND nombre=$4 LIMIT 1',
            [local, origen, p.categoria, p.nombre])).rows[0];
          if (ex) {
            await client.query('UPDATE caja_productos SET detalle=$1, precio=$2, destino=$3, orden=$4, activo=true, extra_cocina=$6 WHERE id=$5', [p.detalle, p.precio, dest, i, ex.id, extra]);
            vistos.push(ex.id); resumen.actualizados++;
          } else {
            const n = (await client.query('INSERT INTO caja_productos (local, categoria, nombre, detalle, precio, costo, destino, orden, origen, extra_cocina) VALUES ($1,$2,$3,$4,$5,0,$6,$7,$8,$9) RETURNING id',
              [local, p.categoria, p.nombre, p.detalle, p.precio, dest, i, origen, extra])).rows[0];
            vistos.push(n.id); resumen.nuevos++;
          }
        }
        // lo que se sacó de la planilla queda pausado (no se borra: puede estar en mesas o reportes)
        const pz = await client.query('UPDATE caja_productos SET activo=false WHERE local=$1 AND origen=$2 AND activo AND NOT (id = ANY($3::int[]))', [local, origen, vistos]);
        resumen.pausados += pz.rowCount;
        await client.query('COMMIT');
        resumen.hojas[hoja] = prods.length + ' productos';
      } catch (err) { await client.query('ROLLBACK'); throw err; } finally { client.release(); }
    }
    // los productos de ejemplo del arranque se pausan cuando entra la carta real
    if (resumen.nuevos + resumen.actualizados > 0) {
      const ej = await pool.query('UPDATE caja_productos SET activo=false WHERE origen IS NULL AND activo AND nombre = ANY($1::text[])', [PRODUCTOS_INICIALES.map((x) => x[1])]);
      resumen.pausados += ej.rowCount;
    }
    return resumen;
  }
  app.post('/api/caja/admin/carta/importar', requireCajaAdmin, async (req, res) => {
    try { res.json(await importarCarta(LOCALES.includes(req.body.local) ? req.body.local : 'Wheelwright')); }
    catch (err) { err500(res, Object.assign(err, { status: err.status || 400 }), 'Error al leer la planilla'); }
  });

  // ---------- pantalla de ingreso: usuarios del local y reloj del personal ----------
  // en la PC del local (red interna) se muestran los usuarios para entrar con un clic; en la nube no se listan
  app.get('/api/caja/acceso', async (req, res) => {
    await listo;
    if (!MODO_LOCAL) return res.json({ local: null, usuarios: [] });
    try {
      // en la PC principal (la misma máquina del servidor) solo el encargado; en la PC de mozos, solo los mozos
      const r = await pool.query(`SELECT nombre, login, rol FROM caja_usuarios WHERE local=$1 AND activo AND rol ${esPrincipal(req) ? "= 'cajero'" : "= 'mozo'"} ORDER BY nombre`, [MODO_LOCAL]);
      res.json({ local: MODO_LOCAL, usuarios: r.rows });
    } catch (err) { err500(res, err, 'Error al cargar los usuarios'); }
  });

  const LIMITE_JORNADA = 16 * 3600 * 1000;   // un ingreso sin egreso de hace más de 16 h se toma como olvido: lo siguiente es un ingreso nuevo
  const intentosReloj = new Map();
  app.post('/api/caja/fichar', async (req, res) => {
    await listo;
    const ip = req.ip || '';
    const ahora = Date.now();
    const lista = (intentosReloj.get(ip) || []).filter((t) => ahora - t < 60000);
    if (lista.length >= 20) return res.status(429).json({ error: 'Demasiados intentos: esperá un minuto' });
    lista.push(ahora); intentosReloj.set(ip, lista);
    const local = MODO_LOCAL || (req.body || {}).local;
    const dni = String((req.body || {}).dni || '').replace(/\D/g, '');
    if (!LOCALES.includes(local)) return res.status(400).json({ error: 'Elegí el local' });
    if (dni.length < 6 || dni.length > 9) return res.status(400).json({ error: 'Ingresá tu DNI sin puntos' });
    try {
      if (!MODO_LOCAL && ((await config()).modo_local || []).includes(local)) return res.status(409).json({ error: `En ${local} se ficha desde la PC del local` });
      const p = (await pool.query('SELECT id, nombre FROM caja_personal WHERE dni=$1 AND activo ORDER BY id DESC LIMIT 1', [dni])).rows[0];
      if (!p) return res.status(404).json({ error: 'Ese DNI no está cargado. Pedile al encargado que lo agregue.' });
      const ult = (await pool.query('SELECT tipo, momento FROM caja_fichadas WHERE personal_id=$1 AND local=$2 AND NOT anulada ORDER BY momento DESC LIMIT 1', [p.id, local])).rows[0];
      const hace = ult ? ahora - new Date(ult.momento).getTime() : Infinity;
      // el mismo DNI dos veces seguidas (doble Enter): no se registra de nuevo
      if (ult && hace < 60000) return res.json({ nombre: p.nombre, tipo: ult.tipo, momento: ult.momento, repetida: true });
      const tipo = ult && ult.tipo === 'ingreso' && hace < LIMITE_JORNADA ? 'egreso' : 'ingreso';
      const olvido = !!(ult && ult.tipo === 'ingreso' && hace >= LIMITE_JORNADA);
      const f = (await pool.query("INSERT INTO caja_fichadas (personal_id, local, tipo, origen) VALUES ($1,$2,$3,'reloj') RETURNING momento", [p.id, local, tipo])).rows[0];
      let horas = null;
      if (tipo === 'egreso') horas = Math.round((new Date(f.momento) - new Date(ult.momento)) / 360000) / 10;
      res.json({ nombre: p.nombre, tipo, momento: f.momento, horas, olvido });
    } catch (err) { err500(res, err, 'Error al fichar'); }
  });

  // horas de cada persona: cada ingreso se cierra con el egreso siguiente
  function resumenHoras(filas) {
    const porPersona = new Map();
    for (const f of filas) {
      if (f.anulada) continue;
      const k = f.personal_id + '|' + f.local;
      if (!porPersona.has(k)) porPersona.set(k, { personal_id: f.personal_id, nombre: f.nombre, dni: f.dni, local: f.local, horas: 0, jornadas: 0, sinEgreso: 0, sinIngreso: 0, abierto: null });
      const r = porPersona.get(k);
      if (f.tipo === 'ingreso') { if (r.abierto) r.sinEgreso++; r.abierto = f; }
      else if (r.abierto) { r.horas += (new Date(f.momento) - new Date(r.abierto.momento)) / 3600000; r.jornadas++; r.abierto = null; }
      else r.sinIngreso++;
    }
    return [...porPersona.values()].map((r) => ({ ...r, horas: Math.round(r.horas * 100) / 100, enCurso: !!r.abierto, abierto: undefined }))
      .sort((a, b) => a.local.localeCompare(b.local) || a.nombre.localeCompare(b.nombre));
  }
  const momentoAR = (v) => {   // 'AAAA-MM-DDTHH:MM' en hora de Argentina
    const m = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})$/.exec(String(v || '').trim());
    return m ? `${m[1]}T${m[2]}:00-03:00` : null;
  };

  // ---------- análisis de ventas (admin): todo lo vendido queda guardado; esto lo resume por período ----------
  function grupoVenta(it, origenes) {
    if (it.tipo === 'vino_botella') return 'Vinos (botella)';
    if (it.tipo === 'vino_copa' || it.categoria === 'Vinos por copa') return 'Copas';
    const o = origenes.get(Number(it.ref_id)) || '';
    if (o === 'planilla:Tragos' || o === 'planilla:Bebidas') return 'Tragos y bebidas';
    if (o === 'planilla:Platos' || o === 'planilla:Mediodia' || it.destino === 'cocina') return 'Cocina';
    return it.destino === 'cocina' ? 'Cocina' : 'Otros';
  }
  async function datosVentas(q) {
    const fecha = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? v : null;
    const hoy = hoyAR();
    const desde = fecha(q.desde) || hoy.slice(0, 8) + '01', hasta = fecha(q.hasta) || hoy;
    const local = LOCALES.includes(q.local) ? q.local : null;
    const cs = (await pool.query(`SELECT * FROM caja_cuentas WHERE estado IN ('cobrada','interna')
      AND cerrada_at >= $1::timestamptz AND cerrada_at < ($2::date + 1)::timestamptz AND ($3::text IS NULL OR local=$3)`,
      [`${desde}T00:00:00-03:00`, hasta, local])).rows;
    const ids = cs.map((c) => c.id);
    const its = ids.length ? (await pool.query('SELECT * FROM caja_items WHERE cuenta_id = ANY($1::int[]) AND anulado_at IS NULL', [ids])).rows : [];
    const pgs = ids.length ? (await pool.query('SELECT cuenta_id, medio, monto FROM caja_pagos WHERE cuenta_id = ANY($1::int[])', [ids])).rows : [];
    const anul = (await pool.query(`SELECT i.nombre, i.precio, i.cantidad, i.anulado_motivo FROM caja_items i JOIN caja_cuentas c ON c.id=i.cuenta_id
      WHERE i.anulado_at >= $1::timestamptz AND i.anulado_at < ($2::date + 1)::timestamptz AND ($3::text IS NULL OR c.local=$3)`, [`${desde}T00:00:00-03:00`, hasta, local])).rows;
    const origenes = new Map((await pool.query('SELECT id, origen FROM caja_productos')).rows.map((r) => [r.id, r.origen || '']));
    const porCuenta = new Map(); for (const i of its) { if (!porCuenta.has(i.cuenta_id)) porCuenta.set(i.cuenta_id, []); porCuenta.get(i.cuenta_id).push(i); }
    const pagosDe = new Map(); for (const p of pgs) pagosDe.set(p.cuenta_id, (pagosDe.get(p.cuenta_id) || 0) + num(p.monto));
    const prod = new Map(), dias = new Map(), mozos = new Map(), medios = new Map(), copa = new Map();
    let ventas = 0, mesas = 0, cubiertos = 0, costo = 0, netoProd = 0, servicio = 0, descuentos = 0, internos = 0;
    for (const p of pgs) { const c = cs.find((x) => x.id === p.cuenta_id); if (c && c.estado === 'cobrada') medios.set(p.medio, (medios.get(p.medio) || 0) + num(p.monto)); }
    for (const c of cs) {
      const lista = porCuenta.get(c.id) || [];
      if (esMesaCopa(c.mesa_id)) {   // botellas abiertas para vender por copa: solo costo
        for (const i of lista) { const k = i.nombre; const r = copa.get(k) || { nombre: k, botellas: 0, costo: 0 }; r.botellas += i.cantidad; r.costo += num(i.costo_unit) * i.cantidad; copa.set(k, r); costo += num(i.costo_unit) * i.cantidad; }
        continue;
      }
      if (c.estado === 'interna') { internos += lista.reduce((a, i) => a + num(i.costo_unit) * i.cantidad, 0); continue; }
      const cobrado = pagosDe.get(c.id) || 0;
      mesas++; cubiertos += num(c.cubiertos); ventas += cobrado;
      const tot = totales(c, lista, 0);
      const baseNc = tot.total + tot.nc_monto, fnc = tot.nc_monto && baseNc > 0 ? Math.max(0, 1 - tot.nc_monto / baseNc) : 1;
      const fv = (1 - num(c.desc_vinos) / 100) * (1 - num(c.desc_total) / 100) * fnc, fr = (1 - num(c.desc_resto) / 100) * (1 - num(c.desc_total) / 100) * fnc;
      let netoMesa = 0;
      for (const i of lista) {
        const bruto = num(i.precio) * i.cantidad, esV = i.tipo === 'vino_botella' || i.tipo === 'vino_copa' || i.categoria === 'Vinos por copa';
        const neto = bruto * (esV ? fv : fr), cst = num(i.costo_unit) * i.cantidad;
        netoMesa += neto; descuentos += bruto - neto; costo += cst;
        const k = i.tipo + ':' + i.ref_id + ':' + i.nombre;
        const r = prod.get(k) || { nombre: i.nombre, grupo: grupoVenta(i, origenes), categoria: i.categoria || '', cantidad: 0, bruto: 0, neto: 0, costo: 0, conCosto: true, mesas: 0 };
        r.cantidad += i.cantidad; r.bruto += bruto; r.neto += neto; r.costo += cst; r.mesas++; if (!(num(i.costo_unit) > 0)) r.conCosto = false;
        prod.set(k, r);
      }
      netoProd += netoMesa; servicio += Math.max(0, cobrado - netoMesa);
      const dia = new Date(new Date(c.cerrada_at).getTime() - 3 * 3600000).toISOString().slice(0, 10);
      const d = dias.get(dia) || { dia, ventas: 0, mesas: 0, cubiertos: 0 }; d.ventas += cobrado; d.mesas++; d.cubiertos += num(c.cubiertos); dias.set(dia, d);
      const mz = c.mozo || 'Sin asignar', m = mozos.get(mz) || { mozo: mz, mesas: 0, ventas: 0, cubiertos: 0 }; m.mesas++; m.ventas += cobrado; m.cubiertos += num(c.cubiertos); mozos.set(mz, m);
    }
    const r2 = (x) => Math.round(x);
    const productos = [...prod.values()].map((r) => ({ ...r, bruto: r2(r.bruto), neto: r2(r.neto), costo: r2(r.costo), margen: r.conCosto ? r2(r.neto - r.costo) : null }));
    const anulTot = anul.reduce((a, x) => a + num(x.precio) * x.cantidad, 0);
    return { desde, hasta, local, resumen: { ventas: r2(ventas), mesas, cubiertos, ticketMesa: mesas ? r2(ventas / mesas) : 0, ticketCubierto: cubiertos ? r2(ventas / cubiertos) : 0,
      netoProductos: r2(netoProd), servicio: r2(servicio), descuentos: r2(descuentos), costo: r2(costo), internos: r2(internos), anulados: r2(anulTot), anuladosCant: anul.length },
      productos, dias: [...dias.values()].sort((a, b) => a.dia.localeCompare(b.dia)), mozos: [...mozos.values()].sort((a, b) => b.ventas - a.ventas),
      medios: [...medios.entries()].map(([medio, monto]) => ({ medio, monto: r2(monto) })).sort((a, b) => b.monto - a.monto),
      copa: [...copa.values()].map((x) => ({ ...x, costo: r2(x.costo) })).sort((a, b) => b.botellas - a.botellas) };
  }
  app.get('/api/caja/admin/ventas', requireCajaAdmin, async (req, res) => {
    try {
      const d = await datosVentas(req.query);
      if (req.query.formato === 'csv') {
        const q = (v) => `"${String(v == null ? '' : v).replace(/"/g, '""')}"`, n = (v) => String(v == null ? '' : v).replace('.', ',');
        const l = [`Ventas ${d.desde} a ${d.hasta}${d.local ? ' · ' + d.local : ' · los dos locales'}`, '',
          ['Producto', 'Grupo', 'Categoría', 'Cantidad', 'Facturado (con descuentos)', 'Costo', 'Margen', 'Margen %'].map(q).join(';'),
          ...d.productos.sort((a, b) => b.cantidad - a.cantidad).map((p) => [p.nombre, p.grupo, p.categoria, p.cantidad, n(p.neto), p.conCosto ? n(p.costo) : 'sin costo', p.margen == null ? '' : n(p.margen), p.margen == null || !p.neto ? '' : n(Math.round(p.margen / p.neto * 1000) / 10)].map(q).join(';')),
          '', ['Día', 'Ventas', 'Mesas', 'Cubiertos'].map(q).join(';'), ...d.dias.map((x) => [x.dia, n(x.ventas), x.mesas, x.cubiertos].map(q).join(';')),
          '', ['Mozo', 'Mesas', 'Cubiertos', 'Ventas'].map(q).join(';'), ...d.mozos.map((x) => [x.mozo, x.mesas, x.cubiertos, n(x.ventas)].map(q).join(';')),
          '', ['Medio de pago', 'Monto'].map(q).join(';'), ...d.medios.map((x) => [x.medio, n(x.monto)].map(q).join(';'))];
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="ventas-${d.desde}-a-${d.hasta}${d.local ? '-' + d.local : ''}.csv"`);
        return res.send('\ufeff' + l.join('\r\n'));
      }
      res.json(d);
    } catch (err) { err500(res, err, 'Error al armar el análisis de ventas'); }
  });

  app.get('/api/caja/admin/personal', requireCajaAdmin, async (req, res) => {
    try { res.json((await pool.query('SELECT id, nombre, dni, activo FROM caja_personal ORDER BY activo DESC, nombre')).rows); }
    catch (err) { err500(res, err, 'Error al cargar el personal'); }
  });
  app.post('/api/caja/admin/personal', requireCajaAdmin, async (req, res) => {
    const nombre = String((req.body || {}).nombre || '').trim();
    const dni = String((req.body || {}).dni || '').replace(/\D/g, '');
    if (!nombre || dni.length < 6 || dni.length > 9) return res.status(400).json({ error: 'Completá el nombre y el DNI (sin puntos)' });
    try {
      await pool.query(`INSERT INTO caja_personal (nombre, dni) VALUES ($1,$2)
        ON CONFLICT (dni) DO UPDATE SET nombre=EXCLUDED.nombre, activo=true`, [nombre, dni]);
      res.json({ ok: true });
    } catch (err) { err500(res, err, 'Error al guardar'); }
  });
  app.put('/api/caja/admin/personal/:id', requireCajaAdmin, async (req, res) => {
    try { await pool.query('UPDATE caja_personal SET activo=$1 WHERE id=$2', [req.body.activo !== false, req.params.id]); res.json({ ok: true }); }
    catch (err) { err500(res, err, 'Error al guardar'); }
  });
  app.get('/api/caja/admin/fichadas', requireCajaAdmin, async (req, res) => {
    const mes = /^\d{4}-\d{2}$/.test(String(req.query.mes || '')) ? req.query.mes : hoyAR().slice(0, 7);
    const [a, m] = mes.split('-').map(Number);
    const sig = `${m === 12 ? a + 1 : a}-${String(m === 12 ? 1 : m + 1).padStart(2, '0')}`;
    const local = LOCALES.includes(req.query.local) ? req.query.local : null;
    try {
      const r = await pool.query(`SELECT f.id, f.personal_id, f.local, f.tipo, f.momento, f.origen, f.usuario, f.nota, f.anulada, p.nombre, p.dni
        FROM caja_fichadas f LEFT JOIN caja_personal p ON p.id=f.personal_id
        WHERE f.momento >= $1::timestamptz AND f.momento < $2::timestamptz AND ($3::text IS NULL OR f.local=$3)
        ORDER BY f.momento`, [`${mes}-01T00:00:00-03:00`, `${sig}-01T00:00:00-03:00`, local]);
      const filas = r.rows.map((f) => ({ ...f, nombre: f.nombre || '(persona borrada)' }));
      const resumen = resumenHoras(filas);
      if (req.query.formato === 'csv') {
        const q = (v) => `"${String(v == null ? '' : v).replace(/"/g, '""')}"`;
        const hora = (d) => new Date(new Date(d).getTime() - 3 * 3600000).toISOString().slice(0, 16).replace('T', ' ');
        const lineas = ['Resumen ' + mes, ['Local', 'Nombre', 'DNI', 'Horas', 'Jornadas', 'Ingresos sin egreso', 'Egresos sin ingreso'].map(q).join(';'),
          ...resumen.map((x) => [x.local, x.nombre, x.dni, String(x.horas).replace('.', ','), x.jornadas, x.sinEgreso + (x.enCurso ? 1 : 0), x.sinIngreso].map(q).join(';')),
          '', 'Fichadas', ['Fecha y hora', 'Local', 'Nombre', 'DNI', 'Tipo', 'Origen', 'Anulada', 'Nota'].map(q).join(';'),
          ...filas.map((f) => [hora(f.momento), f.local, f.nombre, f.dni, f.tipo, f.origen === 'admin' ? 'Cargada por ' + (f.usuario || 'admin') : 'Reloj', f.anulada ? 'Sí' : '', f.nota].map(q).join(';'))];
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="horarios-${mes}${local ? '-' + local : ''}.csv"`);
        return res.send('\ufeff' + lineas.join('\r\n'));
      }
      res.json({ mes, fichadas: filas, resumen });
    } catch (err) { err500(res, err, 'Error al cargar los horarios'); }
  });
  app.post('/api/caja/admin/fichadas', requireCajaAdmin, async (req, res) => {
    const { personal_id, local, tipo, momento, nota } = req.body || {};
    const m = momentoAR(momento);
    if (!LOCALES.includes(local) || !['ingreso', 'egreso'].includes(tipo) || !m || !personal_id) return res.status(400).json({ error: 'Completá persona, local, tipo, día y hora' });
    try {
      await pool.query("INSERT INTO caja_fichadas (personal_id, local, tipo, momento, origen, usuario, nota) VALUES ($1,$2,$3,$4,'admin',$5,$6)",
        [personal_id, local, tipo, m, (quien(req) || {}).nombre || 'Administrador', String(nota || '').trim() || null]);
      res.json({ ok: true });
    } catch (err) { err500(res, err, 'Error al guardar la fichada'); }
  });
  app.put('/api/caja/admin/fichadas/:id', requireCajaAdmin, async (req, res) => {
    const b = req.body || {};
    try {
      if (b.momento !== undefined) {
        const m = momentoAR(b.momento);
        if (!m) return res.status(400).json({ error: 'Revisá el día y la hora' });
        await pool.query('UPDATE caja_fichadas SET momento=$1, usuario=$2 WHERE id=$3', [m, (quien(req) || {}).nombre || 'Administrador', req.params.id]);
      }
      if (b.anulada !== undefined) await pool.query('UPDATE caja_fichadas SET anulada=$1 WHERE id=$2', [!!b.anulada, req.params.id]);
      if (b.tipo !== undefined && ['ingreso', 'egreso'].includes(b.tipo)) await pool.query('UPDATE caja_fichadas SET tipo=$1 WHERE id=$2', [b.tipo, req.params.id]);
      res.json({ ok: true });
    } catch (err) { err500(res, err, 'Error al guardar la fichada'); }
  });

  // ---------- administración ----------
  app.get('/api/caja/admin/config', requireCajaAdmin, async (req, res) => {
    try {
      const [cfg, us, pr, ms] = await Promise.all([
        config(),
        pool.query('SELECT id, nombre, login, local, rol, activo FROM caja_usuarios ORDER BY local, nombre'),
        pool.query('SELECT * FROM caja_productos ORDER BY categoria, orden, nombre'),
        pool.query('SELECT * FROM caja_mesas ORDER BY local, sector, id'),
      ]);
      res.json({ config: cfg, usuarios: us.rows, productos: pr.rows.map((p) => ({ ...p, precio: num(p.precio), costo: num(p.costo) })), mesas: ms.rows, locales: LOCALES, serviceAccount: serviceAccountEmail() });
    } catch (err) { err500(res, err, 'Error al cargar la configuración'); }
  });
  app.post('/api/caja/admin/pc-autorizada', requireCajaAdmin, async (req, res) => {
    const nombre = String((req.body || {}).nombre || '').trim().slice(0, 60) || 'PC de afuera';
    try {
      const cfg = await config();
      const lista = (cfg.pcs_autorizadas || []).filter((p) => p.huella !== huella(cookiePc(req) || ''));
      const t = require('crypto').randomBytes(32).toString('base64url');
      lista.push({ huella: huella(t), nombre, desde: new Date().toISOString() });
      await pool.query("INSERT INTO caja_config (clave, valor) VALUES ('pcs_autorizadas',$1) ON CONFLICT (clave) DO UPDATE SET valor=EXCLUDED.valor", [JSON.stringify(lista)]);
      res.setHeader('Set-Cookie', `${COOKIE_PC}=${t}; Path=/; Max-Age=${10 * 365 * 24 * 3600}; HttpOnly; SameSite=Lax${req.secure ? '; Secure' : ''}`);
      res.json({ ok: true });
    } catch (err) { err500(res, err, 'Error al autorizar la PC'); }
  });
  app.get('/api/caja/admin/pc-autorizada', requireCajaAdmin, async (req, res) => {
    try {
      const cfg = await config(), mia = huella(cookiePc(req) || '');
      res.json({ pcs: (cfg.pcs_autorizadas || []).map((p) => ({ nombre: p.nombre, desde: p.desde, id: p.huella.slice(0, 12), esta: p.huella === mia })) });
    } catch (err) { err500(res, err, 'Error al cargar las PCs'); }
  });
  app.delete('/api/caja/admin/pc-autorizada/:id', requireCajaAdmin, async (req, res) => {
    try {
      const cfg = await config();
      const lista = (cfg.pcs_autorizadas || []).filter((p) => p.huella.slice(0, 12) !== req.params.id);
      await pool.query("INSERT INTO caja_config (clave, valor) VALUES ('pcs_autorizadas',$1) ON CONFLICT (clave) DO UPDATE SET valor=EXCLUDED.valor", [JSON.stringify(lista)]);
      res.json({ ok: true });
    } catch (err) { err500(res, err, 'Error al quitar la PC'); }
  });
  app.put('/api/caja/admin/config', requireCajaAdmin, async (req, res) => {
    const permitidas = ['comision_tarjeta', 'servicio_mesa', 'mozos', 'cambio_sugerido', 'emails_cierre', 'envio_auto', 'socios', 'turnos', 'traslados_desde', 'modo_local', 'carta_sigue_stock'];
    try {
      for (const [k, v] of Object.entries(req.body || {})) {
        if (!permitidas.includes(k)) continue;
        if (k === 'carta_sigue_stock' && (!Array.isArray(v) || v.some((x) => !LOCALES.includes(x)))) return res.status(400).json({ error: 'Local inválido' });
        if (k === 'modo_local' && (!Array.isArray(v) || v.some((x) => !LOCALES.includes(x)))) return res.status(400).json({ error: 'Local inválido' });
        if (k === 'mozos' && (typeof v !== 'object' || Array.isArray(v) || !v || Object.entries(v).some(([l, x]) => !LOCALES.includes(l) || !Array.isArray(x)))) return res.status(400).json({ error: 'Revisá los mozos' });
        if (k === 'emails_cierre' && (!Array.isArray(v) || v.some((e) => !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)))) return res.status(400).json({ error: 'Revisá los mails' });
        await pool.query('INSERT INTO caja_config (clave, valor) VALUES ($1,$2) ON CONFLICT (clave) DO UPDATE SET valor=EXCLUDED.valor', [k, JSON.stringify(v)]);
      }
      res.json({ ok: true });
    } catch (err) { err500(res, err, 'Error al guardar la configuración'); }
  });
  app.post('/api/caja/admin/usuarios', requireCajaAdmin, async (req, res) => {
    const { nombre, login, local, rol, password } = req.body || {};
    if (!nombre || !login || !LOCALES.includes(local) || !password) return res.status(400).json({ error: 'Completá nombre, usuario, local y contraseña' });
    // los mozos entran con un PIN de 4 números; encargado y admin, con una contraseña de al menos 6 caracteres
    if (rol === 'mozo' && !/^\d{4}$/.test(String(password))) return res.status(400).json({ error: 'El PIN del mozo tiene que ser de 4 números' });
    if (rol !== 'mozo' && String(password).length < 6) return res.status(400).json({ error: 'La contraseña tiene que tener al menos 6 caracteres' });
    try {
      await pool.query(`INSERT INTO caja_usuarios (nombre, login, local, rol, pass_hash) VALUES ($1,$2,$3,$4,$5)
        ON CONFLICT (login, local) DO UPDATE SET nombre=EXCLUDED.nombre, rol=EXCLUDED.rol, pass_hash=EXCLUDED.pass_hash, activo=true`,
        [String(nombre).trim(), String(login).trim().toLowerCase(), local, ['admin', 'mozo'].includes(rol) ? rol : 'cajero', hashPass(password)]);
      res.json({ ok: true });
    } catch (err) { err500(res, err, 'Error al guardar el usuario'); }
  });
  app.put('/api/caja/admin/usuarios/:id', requireCajaAdmin, async (req, res) => {
    try { await pool.query('UPDATE caja_usuarios SET activo=$1 WHERE id=$2', [req.body.activo !== false, req.params.id]); res.json({ ok: true }); }
    catch (err) { err500(res, err, 'Error al guardar el usuario'); }
  });
  app.post('/api/caja/admin/productos', requireCajaAdmin, async (req, res) => {
    const p = req.body || {};
    if (!p.nombre || !p.categoria || !(num(p.precio) > 0)) return res.status(400).json({ error: 'Completá nombre, categoría y precio' });
    try {
      const vals = [String(p.nombre).trim(), String(p.categoria).trim(), String(p.detalle || '').trim() || null, num(p.precio), num(p.costo),
        p.destino === 'barra' ? 'barra' : 'cocina', p.activo !== false, LOCALES.includes(p.local) ? p.local : null];
      if (p.id) await pool.query('UPDATE caja_productos SET nombre=$1, categoria=$2, detalle=$3, precio=$4, costo=$5, destino=$6, activo=$7, local=$8 WHERE id=$9', [...vals, p.id]);
      else await pool.query('INSERT INTO caja_productos (nombre, categoria, detalle, precio, costo, destino, activo, local) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)', vals);
      res.json({ ok: true });
    } catch (err) { err500(res, err, 'Error al guardar el producto'); }
  });
  // aumento porcentual por categoría, con redondeo a $500 hacia arriba
  app.post('/api/caja/admin/productos/aumento', requireCajaAdmin, async (req, res) => {
    const pct = num(req.body.porcentaje);
    if (!pct) return res.status(400).json({ error: 'Ingresá el porcentaje' });
    try {
      const r = await pool.query(`UPDATE caja_productos SET precio = CASE WHEN $3 THEN CEIL(precio*(1+$1/100.0)/500)*500 ELSE ROUND(precio*(1+$1/100.0)) END
        WHERE ($2::text IS NULL OR categoria=$2) RETURNING id`, [pct, req.body.categoria || null, req.body.redondear !== false]);
      res.json({ ok: true, productos: r.rowCount });
    } catch (err) { err500(res, err, 'Error al aplicar el aumento'); }
  });

  // ---------- traslados Wheelwright → Pichincha ----------
  // Cada celda de viaje de la planilla de traslados (pestaña del mes, columna con la fecha) se pasa una sola vez
  // como 'transferencia'. Si la cantidad de una celda se corrige, se pasa la diferencia.
  async function sincronizarTraslados() {
    const cfg = await config();
    const desde = cfg.traslados_desde || hoyAR();
    const pr = await pool.query("SELECT local, tipo, url FROM vino_planillas WHERE url IS NOT NULL AND url<>''");
    const url = (pr.rows.find((r) => r.tipo === 'traslados') || {}).url;
    if (!url) return { error: 'No hay planilla de traslados configurada' };
    const filas = marcarSkuUnicos(await leerTraslados(url)).filter((r) => r.fecha >= desde);
    const vinos = (await pool.query('SELECT * FROM vinos')).rows;
    const R = resolvedorVinos(vinos);
    filas.forEach((r) => { const v = R.porSku(r); if (v) R.aprender(r, v); });
    const out = { leidos: filas.length, aplicados: 0, nuevosEnPichincha: [], sinReconocer: [] };
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const enPich = new Set((await client.query("SELECT vino_id FROM vino_locales WHERE local='Pichincha'")).rows.map((r) => r.vino_id));
      for (const r of filas) {
        const v = R.resolver(r);
        if (!v) { out.sinReconocer.push(`${r.hoja} · ${r.etiqueta || r.sku}`); continue; }
        const clave = `${norm(r.hoja)}|${r.fecha}|${v.id}`;
        const prev = (await client.query('SELECT cantidad FROM caja_traslados_aplicados WHERE clave=$1 FOR UPDATE', [clave])).rows[0];
        const dif = num(r.cantidad) - (prev ? num(prev.cantidad) : 0);
        if (!dif) continue;
        const grupo = `trs-${clave}-${Date.now()}`;
        for (const [lc, c] of [['Wheelwright', -dif], ['Pichincha', dif]]) {
          await vincularLocal(client, v.id, lc);
          await client.query(`INSERT INTO vino_movimientos (vino_id, local, tipo, cantidad, costo_unit, fecha, nota, grupo, usuario)
            VALUES ($1,$2,'transferencia',$3,$4,$5,$6,$7,'planilla de traslados')`,
            [v.id, lc, c, num(v.costo), r.fecha, `Traslado Wheelwright → Pichincha (${r.hoja}, ${r.fecha.slice(8, 10)}/${r.fecha.slice(5, 7)})`, grupo]);
        }
        await client.query(`INSERT INTO caja_traslados_aplicados (clave, vino_id, cantidad, fecha) VALUES ($1,$2,$3,$4)
          ON CONFLICT (clave) DO UPDATE SET cantidad=EXCLUDED.cantidad`, [clave, v.id, num(r.cantidad), r.fecha]);
        if (!enPich.has(v.id)) { enPich.add(v.id); out.nuevosEnPichincha.push(v); }
        out.aplicados++;
      }
      await client.query('COMMIT');
    } catch (err) { await client.query('ROLLBACK'); throw err; } finally { client.release(); }
    // los vinos que Pichincha no tenía se copian de la planilla madre (Wheelwright costos) a la de Pichincha
    if (out.nuevosEnPichincha.length) {
      try { out.copiadosAPlanilla = await copiarAPlanillaPichincha(out.nuevosEnPichincha, pr.rows); }
      catch (e) { out.errorPlanilla = e.message; }
    }
    out.nuevosEnPichincha = out.nuevosEnPichincha.map((v) => v.nombre);
    return out;
  }

  async function copiarAPlanillaPichincha(vinosNuevos, planillas) {
    const urlW = (planillas.find((r) => r.local === 'Wheelwright' && r.tipo === 'catalogo') || {}).url;
    const urlP = (planillas.find((r) => r.local === 'Pichincha' && r.tipo === 'catalogo') || {}).url;
    if (!urlW || !urlP) throw new Error('Faltan las planillas de costos de Wheelwright o de Pichincha');
    const [fw, fp] = await Promise.all([leerHoja(urlW), leerHoja(urlP)]);
    const cw = columnasCatalogo(fw), cp = columnasCatalogo(fp);
    const cel = (f, k) => (k >= 0 && f[k] != null ? String(f[k]).trim() : '');
    const claveFila = (f, c) => claveVino(cel(f, c.etiqueta), cel(f, c.cepa), cel(f, c.bodega));
    const yaEnP = new Set(fp.slice(cp.h + 1).map((f) => claveFila(f, cp)));
    const filasW = new Map(fw.slice(cw.h + 1).map((f) => [claveFila(f, cw), f]));
    const headW = (fw[cw.h] || []).map(norm), headP = (fp[cp.h] || []).map(norm);
    const nuevas = [];
    for (const v of vinosNuevos) {
      const clave = v.clave || claveVino(v.nombre, v.varietal, v.bodega);
      if (yaEnP.has(clave)) continue;
      const fW = filasW.get(clave);
      const fila = headP.map((hP, k) => {
        if (k === cp.etiqueta) return fW ? cel(fW, cw.etiqueta) : v.nombre;
        if (k === cp.cepa) return fW ? cel(fW, cw.cepa) : v.varietal || '';
        if (k === cp.bodega) return fW ? cel(fW, cw.bodega) : v.bodega || '';
        if (k === cp.tipo) return fW ? cel(fW, cw.tipo) : String(v.tipo || '').toUpperCase();
        if (k === cp.precio) return fW ? cel(fW, cw.precio) : String(num(v.precio_botella) || '');
        if (k === cp.costo || (cp.costo < 0 && k === cp.costoAlt)) return fW ? (cel(fW, cw.costo) || cel(fW, cw.costoAlt)) : String(num(v.costo) || '');
        if (k === cp.sku) return 'V' + String(v.id).padStart(4, '0');
        if (k === cp.proveedor) return fW ? cel(fW, cw.proveedor) : v.proveedor || '';
        if (k === cp.region) return fW ? cel(fW, cw.region) : v.region || '';
        if (!fW || !hP) return '';
        const kW = headW.indexOf(hP);
        return kW >= 0 ? cel(fW, kW) : '';
      });
      nuevas.push(fila);
      yaEnP.add(clave);
    }
    if (!nuevas.length) return 0;
    const titulo = fp.hoja.title.replace(/'/g, "''");
    await sheetsClient().spreadsheets.values.append({
      spreadsheetId: fp.hoja.id, range: `'${titulo}'!A1`, valueInputOption: 'USER_ENTERED', insertDataOption: 'INSERT_ROWS',
      requestBody: { values: nuevas },
    });
    return nuevas.length;
  }

  app.post('/api/caja/admin/traslados/sincronizar', requireCajaAdmin, async (req, res) => {
    try { res.json(await sincronizarTraslados()); } catch (err) { err500(res, err, err.message || 'Error al sincronizar los traslados'); }
  });
  // cada 15 minutos (sin el cron de Railway, que reinicia el servidor)
  if (process.env.GOOGLE_CREDENTIALS) {
    setInterval(() => { sincronizarTraslados().catch((e) => console.error('Traslados:', e.message)); }, 15 * 60 * 1000).unref();
    // la carta (tragos, platos, mediodía) se relee de la planilla al arrancar y cada 15 minutos
    const cartaAuto = () => listo.then(async () => {
      for (const l of LOCALES) await importarCarta(l).catch((e) => console.error('Carta desde planilla ' + l + ':', e.message));
    });
    setTimeout(cartaAuto, 20 * 1000).unref();
    setInterval(cartaAuto, 15 * 60 * 1000).unref();
  }

  // ---------- página ----------
  app.get(['/caja', '/caja/'], (req, res) => res.sendFile(path.join(__dirname, 'public', 'caja.html')));
  app.get(['/reloj', '/reloj/'], (req, res) => res.sendFile(path.join(__dirname, 'public', 'reloj.html')));

  // carta del QR (vinitorosario.com/carta y /wheelwright/carta): qué vinos tienen stock en cada local.
  // Público, sin costos ni cantidades: solo disponible sí/no. Si el local no tiene activado "la carta sigue el stock",
  // responde activo:false y la carta muestra lo de siempre.
  if (!MODO_LOCAL) {
    app.get('/api/public/carta-stock/:local', async (req, res) => {
      const local = LOCALES.find((l) => l.toLowerCase() === String(req.params.local).toLowerCase());
      if (!local) return res.status(404).json({ error: 'Local inválido' });
      try {
        const cfg = await config();
        if (!(cfg.carta_sigue_stock || []).includes(local)) return res.json({ local, activo: false, vinos: [] });
        const r = await pool.query(`SELECT v.tipo, v.nombre, v.varietal, v.bodega,
            COALESCE((SELECT SUM(m.cantidad) FROM vino_movimientos m WHERE m.vino_id=v.id AND m.local=$1),0) AS stock
          FROM vinos v JOIN vino_locales vl ON vl.vino_id=v.id AND vl.local=$1`, [local]);
        res.set('Cache-Control', 'public, max-age=30');
        res.json({ local, activo: true, vinos: r.rows.map((v) => ({ tipo: v.tipo, etiqueta: v.nombre, cepa: v.varietal, bodega: v.bodega, disponible: num(v.stock) >= 1 })) });
      } catch (err) { err500(res, err, 'Error'); }
    });
  }

  // sincronización con los servidores de los locales
  if (!MODO_LOCAL) require('./caja-sync').montarNube(app, pool, { config, reporteDeCierre, LOCALES, listo });

  // para pruebas y para la etapa de reportes
  return { listo: Promise.all([listo, facturas.listo]), totales, carta, efectivoEsperado, sincronizarTraslados, importarCarta, copiarAPlanillaPichincha, config, hashPass };
};
module.exports.hashPass = hashPass;
module.exports.checkPass = checkPass;
