// =====================================================================
// ---------- CAJA: facturación de mesas con ARCA ----------
// El encargado elige qué mesas cobradas se facturan (consumidor final o con CUIT). La factura la emite
// el servidor que opera el local (el del local si está en modo local; si no, la nube). Si no hay internet,
// queda pendiente y se reintenta sola. Cuando ARCA devuelve el CAE, se imprime en el Sector 1.
// Configuración (datos fiscales, punto de venta de cada local, ambiente de prueba o real) en
// Configuración → Facturación ARCA. La clave y los certificados viven en caja_arca_cred.
// =====================================================================
const arca = require('./caja-arca');

module.exports = function montarFacturas(app, pool, h) {
  const { config, requireCaja, requireCajaAdmin, soloEncargado, esPrincipal, MODO_LOCAL, LOCALES, fallo, err500, imprimir, datosCuenta, num } = h;
  const IDENT_CF = 10000000; // desde este importe hay que identificar al consumidor final

  async function init() {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS caja_arca_cred (
        local TEXT PRIMARY KEY, key_pem TEXT, csr_pem TEXT, alias TEXT, cert_homologacion TEXT, cert_produccion TEXT, updated_at TIMESTAMPTZ DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS caja_arca_ta (
        local TEXT NOT NULL, ambiente TEXT NOT NULL, origen TEXT NOT NULL, token TEXT NOT NULL, sign TEXT NOT NULL, vence TIMESTAMPTZ NOT NULL,
        PRIMARY KEY (local, ambiente, origen)
      );
      CREATE TABLE IF NOT EXISTS caja_facturas (
        id SERIAL PRIMARY KEY, local TEXT NOT NULL, cuenta_id INTEGER NOT NULL, turno_id INTEGER, ambiente TEXT NOT NULL,
        letra TEXT NOT NULL, cbte_tipo INTEGER NOT NULL, pto_vta INTEGER NOT NULL, numero INTEGER, fecha TEXT,
        total NUMERIC NOT NULL, neto NUMERIC NOT NULL, iva NUMERIC NOT NULL,
        doc_tipo INTEGER NOT NULL, doc_nro TEXT NOT NULL, cond_iva INTEGER NOT NULL, receptor TEXT,
        cae TEXT, cae_vto TEXT, estado TEXT NOT NULL DEFAULT 'pendiente', error TEXT, intentos INTEGER DEFAULT 0,
        usuario TEXT, created_at TIMESTAMPTZ DEFAULT now(), emitida_at TIMESTAMPTZ
      );
      CREATE INDEX IF NOT EXISTS idx_caja_facturas_cuenta ON caja_facturas(cuenta_id);
    `);
  }
  const listo = init().catch((e) => console.error('Error creando tablas de facturación:', e));

  const cfgArca = async () => {
    const a = (await config()).arca || {};
    return { cuit: '', razon_social: '', fantasia: 'VINITO', iibb: '', inicio: '', ambiente: 'homologacion', locales: {}, ...a };
  };
  // quién emite las facturas de un local: su servidor si está en modo local; si no, la nube
  const emiteAca = async (local) => (MODO_LOCAL ? local === MODO_LOCAL : !((await config()).modo_local || []).includes(local));
  const cred = async (local) => (await pool.query('SELECT * FROM caja_arca_cred WHERE local=$1', [local])).rows[0] || null;
  function listoParaFacturar(a, c, local) {
    const l = (a.locales || {})[local] || {};
    const cert = c && c[a.ambiente === 'produccion' ? 'cert_produccion' : 'cert_homologacion'];
    const falta = [];
    if (!arca.cuitOk(a.cuit)) falta.push('CUIT');
    if (!a.razon_social) falta.push('razón social');
    if (!(Number(l.pto_vta) > 0)) falta.push('punto de venta');
    if (!c || !c.key_pem) falta.push('pedido de certificado');
    else if (!cert) falta.push(`certificado ${a.ambiente === 'produccion' ? 'real' : 'de prueba'}`);
    return { activo: !!l.activo && !falta.length, falta, ambiente: a.ambiente };
  }

  // ---------- autorización de ARCA (token y sign, 12 h) ----------
  async function autorizacion(local, amb, c) {
    const r = (await pool.query('SELECT token, sign FROM caja_arca_ta WHERE local=$1 AND ambiente=$2 AND vence > now() + interval \'5 minutes\' ORDER BY vence DESC LIMIT 1', [local, amb])).rows[0];
    if (r) return r;
    const cert = c[amb === 'produccion' ? 'cert_produccion' : 'cert_homologacion'];
    const ta = await arca.loginWSAA(amb, cert, c.key_pem);
    await pool.query(`INSERT INTO caja_arca_ta (local, ambiente, origen, token, sign, vence) VALUES ($1,$2,$3,$4,$5,$6)
      ON CONFLICT (local, ambiente, origen) DO UPDATE SET token=EXCLUDED.token, sign=EXCLUDED.sign, vence=EXCLUDED.vence`, [local, amb, MODO_LOCAL ? 'local' : 'nube', ta.token, ta.sign, ta.vence]);
    return ta;
  }

  // ---------- emisión (de a una: la numeración la da ARCA) ----------
  let cola = Promise.resolve();
  const enCola = (fn) => { const p = cola.then(fn, fn); cola = p.catch(() => {}); return p; };

  function emitir(facturaId) {
    return enCola(async () => {
      const f = (await pool.query('SELECT * FROM caja_facturas WHERE id=$1', [facturaId])).rows[0];
      if (!f || f.estado !== 'pendiente') return f;
      const a = await cfgArca(), c = await cred(f.local);
      try {
        const auth = { ...(await autorizacion(f.local, f.ambiente, c)), cuit: String(a.cuit).replace(/\D/g, '') };
        let res = null;
        // si un intento anterior llegó a pedir un número, se revisa si ARCA ya lo autorizó (se cortó la respuesta)
        if (f.numero) {
          const ya = await arca.consultar(f.ambiente, auth, f.pto_vta, f.cbte_tipo, f.numero).catch((e) => { if (e.red) throw e; return null; });
          if (ya && ya.cae && Math.abs(ya.total - num(f.total)) < 0.01 && String(ya.docNro) === String(f.doc_nro)) res = { numero: f.numero, fecha: ya.fecha, cae: ya.cae, caeVto: ya.caeVto };
        }
        if (!res) {
          const numero = (await arca.ultimoAutorizado(f.ambiente, auth, f.pto_vta, f.cbte_tipo)) + 1, fecha = arca.fechaAR();
          await pool.query('UPDATE caja_facturas SET numero=$1, fecha=$2, intentos=intentos+1 WHERE id=$3', [numero, fecha, f.id]);
          const r = await arca.solicitarCAE(f.ambiente, auth, { ptoVta: f.pto_vta, cbteTipo: f.cbte_tipo, numero, fecha, docTipo: f.doc_tipo, docNro: f.doc_nro,
            condIva: f.cond_iva, total: num(f.total), neto: num(f.neto), iva: num(f.iva) });
          res = { numero, fecha, cae: r.cae, caeVto: r.caeVto };
        }
        const e = (await pool.query(`UPDATE caja_facturas SET estado='emitida', numero=$1, fecha=$2, cae=$3, cae_vto=$4, error=NULL, emitida_at=now() WHERE id=$5 RETURNING *`,
          [res.numero, res.fecha, res.cae, res.caeVto, f.id])).rows[0];
        await imprimirFactura(e, a).catch((err) => console.error('Imprimir factura:', err.message));
        return e;
      } catch (err) {
        if (err.rechazo) {
          await pool.query("UPDATE caja_facturas SET estado='error', numero=NULL, error=$1 WHERE id=$2", [err.message.slice(0, 500), f.id]);
        } else {
          await pool.query('UPDATE caja_facturas SET error=$1 WHERE id=$2', [(err.red ? 'Sin conexión con ARCA: se reintenta sola. ' : '') + err.message.slice(0, 400), f.id]);
        }
        throw err;
      }
    });
  }
  // reintento automático de las pendientes (sin internet, ARCA caído, etc.)
  async function reintentar() {
    try {
      await listo;
      const ps = (await pool.query("SELECT id, local FROM caja_facturas WHERE estado='pendiente' AND created_at > now() - interval '5 days' ORDER BY id")).rows;
      for (const p of ps) {
        if (!(await emiteAca(p.local))) continue;
        try { await emitir(p.id); } catch (e) { if (e.red) break; }
      }
    } catch (e) { console.error('Reintento de facturas:', e.message); }
  }
  setInterval(reintentar, 60000).unref();

  async function imprimirFactura(f, a) {
    a = a || await cfgArca();
    const l = (a.locales || {})[f.local] || {};
    const d = await datosCuenta(pool, f.cuenta_id);
    const cond = Object.values(arca.COND_IVA).find((x) => x.id === f.cond_iva) || arca.COND_IVA.cf;
    await imprimir(pool, f.local, 'barra', f.cuenta_id, {
      tipo: 'factura', letra: f.letra, codigo: String(f.cbte_tipo).padStart(3, '0'), pto_vta: f.pto_vta, numero: f.numero, fecha: f.fecha,
      prueba: f.ambiente !== 'produccion',
      emisor: { razon_social: a.razon_social, fantasia: a.fantasia, cuit: a.cuit, iibb: a.iibb, inicio: a.inicio, domicilio: l.domicilio || '', condicion: 'IVA Responsable Inscripto' },
      receptor: { nombre: f.receptor || '', doc: f.doc_tipo === 99 ? '' : `${f.doc_tipo === 80 ? 'CUIT' : 'DNI'} ${f.doc_nro}`, condicion: cond.nombre, cf: f.cond_iva === 5 },
      mesa: d.mesa, comanda: d.numero, lineas: d.lineas, descuentos: d.descuentos, desc_vinos_monto: d.desc_vinos_monto, desc_resto_monto: d.desc_resto_monto,
      desc_total_monto: d.desc_total_monto, servicio: d.servicio, servicio_unit: d.servicio_unit, cubiertos: d.cubiertos,
      total: num(f.total), neto: num(f.neto), iva: num(f.iva), cae: f.cae, cae_vto: f.cae_vto,
      qr: arca.urlQR({ fecha: f.fecha, cuit: String(a.cuit).replace(/\D/g, ''), ptoVta: f.pto_vta, cbteTipo: f.cbte_tipo, numero: f.numero, total: num(f.total), docTipo: f.doc_tipo, docNro: f.doc_nro, cae: f.cae }),
    });
  }

  const vistaFactura = (f) => f && ({ id: f.id, letra: f.letra, pto_vta: f.pto_vta, numero: f.numero, estado: f.estado, error: f.error, total: num(f.total), receptor: f.receptor, cae: f.cae, prueba: f.ambiente !== 'produccion',
    nro: f.numero ? `${String(f.pto_vta).padStart(5, '0')}-${String(f.numero).padStart(8, '0')}` : null });
  async function facturasDe(ids) {
    if (!ids.length) return new Map();
    const r = await pool.query("SELECT * FROM caja_facturas WHERE cuenta_id = ANY($1::int[]) AND estado <> 'descartada' ORDER BY id", [ids]);
    return new Map(r.rows.map((f) => [f.cuenta_id, vistaFactura(f)]));
  }

  // ---------- caja: facturar una mesa cobrada ----------
  // body: { tipo: 'cf' | 'cuit', cuit, nombre, condicion: 'ri'|'mono'|'exento', dni }
  app.post('/api/caja/cuentas/:id/facturar', requireCaja, soloEncargado, async (req, res) => {
    const { local, nombre: usuario } = req.caja;
    if (MODO_LOCAL && !esPrincipal(req)) return res.status(403).json({ error: 'Se factura desde la caja principal' });
    const b = req.body || {};
    try {
      await listo;
      if (!(await emiteAca(local))) throw fallo(409, 'Este local factura desde su caja principal');
      const a = await cfgArca(), c = await cred(local), est = listoParaFacturar(a, c, local);
      if (!est.activo) throw fallo(409, est.falta.length ? 'Falta configurar la facturación: ' + est.falta.join(', ') : 'La facturación con ARCA no está activada en este local');
      const cta = (await pool.query('SELECT * FROM caja_cuentas WHERE id=$1 AND local=$2', [req.params.id, local])).rows[0];
      if (!cta) throw fallo(404, 'Mesa no encontrada');
      if (cta.estado !== 'cobrada') throw fallo(409, cta.estado === 'abierta' ? 'Primero cobrá la mesa' : 'Esta mesa no se factura');
      const previa = (await pool.query("SELECT * FROM caja_facturas WHERE cuenta_id=$1 AND estado IN ('pendiente','emitida')", [cta.id])).rows[0];
      if (previa) throw fallo(409, previa.estado === 'emitida' ? 'Esta mesa ya está facturada' : 'La factura de esta mesa está pendiente: se manda sola cuando vuelve la conexión');
      const total = (await pool.query('SELECT COALESCE(SUM(monto),0) AS t FROM caja_pagos WHERE cuenta_id=$1', [cta.id])).rows[0].t;
      if (!(num(total) > 0)) throw fallo(400, 'La mesa no tiene importe para facturar');
      let letra, docTipo, docNro, cond, receptor;
      if (b.tipo === 'cuit') {
        const cuit = String(b.cuit || '').replace(/\D/g, '');
        if (!arca.cuitOk(cuit)) throw fallo(400, 'Revisá el CUIT: no es válido');
        cond = arca.COND_IVA[b.condicion];
        if (!cond || b.condicion === 'cf') throw fallo(400, 'Elegí la condición frente al IVA del cliente');
        receptor = String(b.nombre || '').trim().slice(0, 80);
        if (!receptor) throw fallo(400, 'Escribí la razón social o el nombre del cliente');
        letra = b.condicion === 'exento' ? 'B' : 'A'; docTipo = 80; docNro = cuit;
      } else {
        const dni = String(b.dni || '').replace(/\D/g, '');
        receptor = String(b.nombre || '').trim().slice(0, 80) || null;
        if (num(total) >= IDENT_CF && (!dni || !receptor)) throw fallo(400, 'Desde $10.000.000 hay que identificar al cliente: nombre y DNI');
        letra = 'B'; cond = arca.COND_IVA.cf; docTipo = dni ? 96 : 99; docNro = dni || '0';
      }
      const imp = arca.importes(num(total));
      const f = (await pool.query(`INSERT INTO caja_facturas (local, cuenta_id, turno_id, ambiente, letra, cbte_tipo, pto_vta, total, neto, iva, doc_tipo, doc_nro, cond_iva, receptor, usuario)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING id`,
        [local, cta.id, cta.cerrada_turno_id, a.ambiente === 'produccion' ? 'produccion' : 'homologacion', letra, arca.CBTE[letra], Number(a.locales[local].pto_vta), imp.total, imp.neto, imp.iva, docTipo, docNro, cond.id, receptor, usuario])).rows[0];
      try {
        const e = await emitir(f.id);
        res.json({ ok: true, factura: vistaFactura(e) });
      } catch (err) {
        const actual = (await pool.query('SELECT * FROM caja_facturas WHERE id=$1', [f.id])).rows[0];
        res.status(err.rechazo ? 422 : 202).json({ ok: false, factura: vistaFactura(actual), error: err.message });
      }
    } catch (err) { err500(res, err, 'Error al facturar'); }
  });
  // una factura rechazada se descarta para volver a facturar la mesa con otros datos
  app.post('/api/caja/facturas/:id/descartar', requireCaja, soloEncargado, async (req, res) => {
    try {
      const r = await pool.query("UPDATE caja_facturas SET estado='descartada' WHERE id=$1 AND local=$2 AND estado='error' RETURNING id", [req.params.id, req.caja.local]);
      if (!r.rows[0]) throw fallo(409, 'Solo se descarta una factura rechazada');
      res.json({ ok: true });
    } catch (err) { err500(res, err, 'Error'); }
  });
  app.post('/api/caja/facturas/:id/reintentar', requireCaja, soloEncargado, async (req, res) => {
    try {
      const f = (await pool.query("SELECT id FROM caja_facturas WHERE id=$1 AND local=$2 AND estado='pendiente'", [req.params.id, req.caja.local])).rows[0];
      if (!f) throw fallo(409, 'No hay nada para reintentar');
      if (!(await emiteAca(req.caja.local))) throw fallo(409, 'Este local factura desde su caja principal');
      const e = await emitir(f.id).catch((err) => { throw fallo(err.rechazo ? 422 : 503, err.message); });
      res.json({ ok: true, factura: vistaFactura(e) });
    } catch (err) { err500(res, err, 'Error'); }
  });
  app.post('/api/caja/facturas/:id/imprimir', requireCaja, soloEncargado, async (req, res) => {
    try {
      const f = (await pool.query("SELECT * FROM caja_facturas WHERE id=$1 AND local=$2 AND estado='emitida'", [req.params.id, req.caja.local])).rows[0];
      if (!f) throw fallo(404, 'Factura no encontrada');
      await imprimirFactura(f);
      res.json({ ok: true });
    } catch (err) { err500(res, err, 'Error al imprimir'); }
  });

  // ---------- configuración (en la nube, el administrador) ----------
  async function estadoAdmin() {
    const a = await cfgArca();
    const creds = new Map((await pool.query('SELECT * FROM caja_arca_cred')).rows.map((c) => [c.local, c]));
    const locales = {};
    for (const l of LOCALES) {
      const c = creds.get(l), certInfo = (pem) => { if (!pem) return null; try { const x = arca.leerCertificado(pem); return { desde: x.desde, hasta: x.hasta, sujeto: x.sujeto }; } catch { return { error: true }; } };
      locales[l] = { ...(a.locales[l] || {}), activo_cfg: !!(a.locales[l] || {}).activo, alias: c ? c.alias : null, pedido: !!(c && c.csr_pem), homologacion: certInfo(c && c.cert_homologacion), produccion: certInfo(c && c.cert_produccion), ...listoParaFacturar(a, c, l) };
    }
    const fs = (await pool.query(`SELECT f.*, c.mesa_id FROM caja_facturas f LEFT JOIN caja_cuentas c ON c.id=f.cuenta_id ORDER BY f.id DESC LIMIT 100`)).rows;
    return { cuit: a.cuit, razon_social: a.razon_social, fantasia: a.fantasia, iibb: a.iibb, inicio: a.inicio, ambiente: a.ambiente, locales,
      facturas: fs.map((f) => ({ ...vistaFactura(f), local: f.local, mesa_id: f.mesa_id, fecha: f.fecha, created_at: f.created_at, usuario: f.usuario })) };
  }
  if (!MODO_LOCAL) {
    app.get('/api/caja/admin/arca', requireCajaAdmin, async (req, res) => { try { await listo; res.json(await estadoAdmin()); } catch (err) { err500(res, err, 'Error'); } });
    app.put('/api/caja/admin/arca', requireCajaAdmin, async (req, res) => {
      const b = req.body || {};
      try {
        const a = await cfgArca();
        const cuit = String(b.cuit ?? a.cuit).replace(/\D/g, '');
        if (cuit && !arca.cuitOk(cuit)) throw fallo(400, 'El CUIT no es válido');
        const locales = { ...a.locales };
        for (const l of LOCALES) {
          const x = (b.locales || {})[l]; if (!x) continue;
          const pv = Math.round(num(x.pto_vta));
          if (x.pto_vta !== '' && x.pto_vta != null && !(pv >= 1 && pv <= 99998)) throw fallo(400, `Revisá el punto de venta de ${l}`);
          locales[l] = { pto_vta: pv || null, domicilio: String(x.domicilio || '').trim().slice(0, 120), activo: !!x.activo };
        }
        const nuevo = { cuit, razon_social: String(b.razon_social ?? a.razon_social).trim().slice(0, 100), fantasia: String(b.fantasia ?? a.fantasia).trim().slice(0, 60),
          iibb: String(b.iibb ?? a.iibb).trim().slice(0, 40), inicio: String(b.inicio ?? a.inicio).trim().slice(0, 20), ambiente: (b.ambiente ?? a.ambiente) === 'produccion' ? 'produccion' : 'homologacion', locales };
        await pool.query("INSERT INTO caja_config (clave, valor) VALUES ('arca',$1) ON CONFLICT (clave) DO UPDATE SET valor=EXCLUDED.valor", [JSON.stringify(nuevo)]);
        res.json(await estadoAdmin());
      } catch (err) { err500(res, err, 'Error al guardar'); }
    });
    // pedido de certificado (.csr): la clave se genera una sola vez por local (nuevo=true la reemplaza)
    app.post('/api/caja/admin/arca/:local/pedido', requireCajaAdmin, async (req, res) => {
      const local = LOCALES.find((l) => l === req.params.local);
      try {
        if (!local) throw fallo(400, 'Local inválido');
        const a = await cfgArca();
        if (!arca.cuitOk(a.cuit) || !a.razon_social) throw fallo(400, 'Primero guardá el CUIT y la razón social');
        let c = await cred(local);
        if (!c || !c.key_pem || req.body.nuevo) {
          const key = arca.generarClave(), alias = 'vinito-' + local.toLowerCase();
          const csr = arca.generarCSR(key, { cuit: String(a.cuit).replace(/\D/g, ''), organizacion: a.razon_social, alias });
          await pool.query(`INSERT INTO caja_arca_cred (local, key_pem, csr_pem, alias, cert_homologacion, cert_produccion, updated_at) VALUES ($1,$2,$3,$4,NULL,NULL,now())
            ON CONFLICT (local) DO UPDATE SET key_pem=EXCLUDED.key_pem, csr_pem=EXCLUDED.csr_pem, alias=EXCLUDED.alias, cert_homologacion=NULL, cert_produccion=NULL, updated_at=now()`, [local, key, csr, alias]);
          await pool.query('DELETE FROM caja_arca_ta WHERE local=$1', [local]);
          c = await cred(local);
        }
        res.json({ alias: c.alias, csr: c.csr_pem, archivo: `pedido-${c.alias}.csr` });
      } catch (err) { err500(res, err, 'Error al generar el pedido'); }
    });
    app.post('/api/caja/admin/arca/:local/certificado', requireCajaAdmin, async (req, res) => {
      const local = LOCALES.find((l) => l === req.params.local), amb = req.body.ambiente === 'produccion' ? 'produccion' : 'homologacion';
      try {
        if (!local) throw fallo(400, 'Local inválido');
        const c = await cred(local);
        if (!c || !c.key_pem) throw fallo(400, 'Primero generá el pedido de certificado de este local');
        let info;
        try { info = arca.leerCertificado(req.body.pem, c.key_pem); } catch (e) { throw fallo(400, e.message); }
        if (new Date(info.hasta) < new Date()) throw fallo(400, 'Ese certificado ya venció');
        await pool.query(`UPDATE caja_arca_cred SET ${amb === 'produccion' ? 'cert_produccion' : 'cert_homologacion'}=$1, updated_at=now() WHERE local=$2`, [info.pem, local]);
        await pool.query('DELETE FROM caja_arca_ta WHERE local=$1 AND ambiente=$2', [local, amb]);
        res.json(await estadoAdmin());
      } catch (err) { err500(res, err, 'Error al guardar el certificado'); }
    });
    // prueba la conexión: servidores de ARCA, autorización del certificado y últimos comprobantes del punto de venta
    app.post('/api/caja/admin/arca/:local/probar', requireCajaAdmin, async (req, res) => {
      const local = LOCALES.find((l) => l === req.params.local);
      const pasos = [];
      try {
        if (!local) throw fallo(400, 'Local inválido');
        const a = await cfgArca(), c = await cred(local), amb = a.ambiente, l = a.locales[local] || {};
        const d = await arca.feDummy(amb).catch((e) => { throw fallo(502, 'No se pudo conectar con ARCA: ' + e.message); });
        pasos.push(`Servidores de ARCA (${amb === 'produccion' ? 'real' : 'prueba'}): ${d.app === 'OK' && d.db === 'OK' && d.auth === 'OK' ? 'funcionando' : `app ${d.app}, base ${d.db}, autorización ${d.auth}`}`);
        if (!c || !c[amb === 'produccion' ? 'cert_produccion' : 'cert_homologacion']) throw fallo(400, `Falta cargar el certificado ${amb === 'produccion' ? 'real' : 'de prueba'} de ${local}`);
        let auth;
        try { auth = { ...(await autorizacion(local, amb, c)), cuit: String(a.cuit).replace(/\D/g, '') }; pasos.push('Certificado: aceptado por ARCA'); } catch (e) {
          if (e.ya_autenticado) { pasos.push('Certificado: aceptado (ARCA ya lo autorizó desde la caja del local)'); return res.json({ ok: true, pasos }); }
          throw fallo(400, e.message);
        }
        if (!(Number(l.pto_vta) > 0)) { pasos.push('Falta el punto de venta'); return res.json({ ok: false, pasos }); }
        for (const letra of ['B', 'A']) {
          const n = await arca.ultimoAutorizado(amb, auth, l.pto_vta, arca.CBTE[letra]).catch((e) => { throw fallo(400, `Punto de venta ${l.pto_vta}: ${e.message}`); });
          pasos.push(`Punto de venta ${l.pto_vta} · Factura ${letra}: último número ${n}`);
        }
        res.json({ ok: true, pasos });
      } catch (err) { if (err.status) return res.status(err.status).json({ error: err.message, pasos }); err500(res, err, 'Error al probar la conexión'); }
    });
  }

  // lo que la caja necesita saber: si factura, y en qué ambiente
  async function estadoCaja(local) {
    await listo;
    const a = await cfgArca(), est = listoParaFacturar(a, await cred(local), local);
    return { activo: est.activo && (await emiteAca(local)), prueba: a.ambiente !== 'produccion' };
  }

  return { listo, facturasDe, estadoCaja };
};
