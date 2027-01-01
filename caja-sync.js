// =====================================================================
// ---------- CAJA: servidor en el local + sincronización con la nube ----------
// Cuando se corta internet, la caja sigue andando: corre en la PC principal del local (local.js)
// con su propia base, y la PC de mozos y la comandera se conectan a ella por la red del local.
//
//  · La NUBE (Railway) manda en la configuración: usuarios, carta, mesas del plano, vinos y su stock
//    (conteos, traslados, ingresos). El local la baja cada minuto ("pull").
//  · El LOCAL manda en la operación: turnos, mesas, ítems, cobros, movimientos de caja, copas abiertas
//    y las bajas de stock de vinos que hace la caja. Todo queda en una cola (sync_cola) y sube a la nube
//    apenas hay internet ("push"), en el mismo orden en que se hizo.
//  · Para que los ids no choquen, la base del local numera desde un rango propio (OFFSET de cada local);
//    en la nube esas filas se guardan con el mismo id.
//  · El stock de cada vino en el local = stock de la nube sin los movimientos del local + todos los
//    movimientos del local (subidos o no). Así no se cuenta dos veces lo que ya subió.
//  · El reporte de cierre lo arma y lo manda la nube cuando le llega el turno cerrado (el local no
//    necesita la clave del mail).
//  · Mientras un local funciona con su servidor, la caja de ese local en la nube queda de solo lectura.
// =====================================================================
const RANGO = 100000000;
const OFFSET = { Wheelwright: 100000000, Pichincha: 200000000 };
const enRango = (local, id) => Number(id) >= OFFSET[local] && Number(id) < OFFSET[local] + RANGO;

// tablas que sube el local, en el orden en que se aplican, y su clave
const TABLAS_PUSH = {
  caja_turnos: ['id'],
  caja_mesas: ['id'],
  caja_cuentas: ['id'],
  caja_items: ['id'],
  caja_pagos: ['id'],
  caja_movimientos: ['id'],
  caja_copas_abiertas: ['local', 'vino_id'],
  vino_movimientos: ['id'],
  caja_fichadas: ['id'],
  caja_facturas: ['id'],
};
const CON_LOCAL = ['caja_turnos', 'caja_mesas', 'caja_cuentas', 'caja_copas_abiertas', 'vino_movimientos', 'caja_fichadas', 'caja_facturas'];

// cada local puede tener su propia clave (CAJA_SYNC_TOKEN_WHEELWRIGHT, CAJA_SYNC_TOKEN_PICHINCHA);
// CAJA_SYNC_TOKEN sirve como clave común (la que se cargó primero, para Wheelwright)
function tokenOk(req, local) {
  const dado = req.get('x-caja-sync') || '';
  return [process.env['CAJA_SYNC_TOKEN_' + String(local || '').toUpperCase()], process.env.CAJA_SYNC_TOKEN]
    .some((t) => t && t.length >= 24 && dado.length === t.length && require('crypto').timingSafeEqual(Buffer.from(dado), Buffer.from(t)));
}

// columnas reales de cada tabla (para armar los INSERT sin confiar en lo que llega)
function columnas(pool) {
  const cache = new Map();
  return async (tabla) => {
    if (!cache.has(tabla)) {
      const r = await pool.query('SELECT column_name FROM information_schema.columns WHERE table_schema=current_schema() AND table_name=$1', [tabla]);
      cache.set(tabla, r.rows.map((x) => x.column_name));
    }
    return cache.get(tabla);
  };
}
async function upsert(db, cols, tabla, pk, fila) {
  const validas = await cols(tabla);
  const ks = Object.keys(fila).filter((k) => validas.includes(k));
  if (!pk.every((k) => ks.includes(k))) throw new Error(`Falta la clave de ${tabla}`);
  const vals = ks.map((k) => (fila[k] !== null && typeof fila[k] === 'object' && !(fila[k] instanceof Date) ? JSON.stringify(fila[k]) : fila[k]));
  const set = ks.filter((k) => !pk.includes(k)).map((k) => `"${k}"=EXCLUDED."${k}"`).join(', ');
  await db.query(`INSERT INTO ${tabla} (${ks.map((k) => `"${k}"`).join(', ')}) VALUES (${ks.map((_, i) => '$' + (i + 1)).join(', ')})
    ON CONFLICT (${pk.map((k) => `"${k}"`).join(', ')}) DO ${set ? 'UPDATE SET ' + set : 'NOTHING'}`, vals);
}

// =====================================================================
// NUBE
// =====================================================================
function montarNube(app, pool, d) {
  const { config, reporteDeCierre, LOCALES } = d;
  const cols = columnas(pool);
  const listo = Promise.resolve(d.listo).then(() => pool.query('ALTER TABLE caja_reportes ADD COLUMN IF NOT EXISTS desde_local BOOLEAN DEFAULT false')).catch((e) => console.error('sync:', e.message));

  function requireSync(req, res, next) {
    const local = req.query.local || (req.body || {}).local;
    if (!LOCALES.includes(local) || !OFFSET[local]) return res.status(400).json({ error: 'Local inválido' });
    if (!tokenOk(req, local)) return res.status(401).json({ error: 'Token de sincronización inválido' });
    req.syncLocal = local;
    next();
  }

  // lo que el local necesita para funcionar sin internet
  app.get('/api/caja/sync/pull', requireSync, async (req, res) => {
    const local = req.syncLocal, off = OFFSET[local];
    await listo;
    try {
      const [cfg, us, pr, ms, vs, vl, ub, st, pe] = await Promise.all([
        pool.query('SELECT clave, valor FROM caja_config'),
        pool.query('SELECT * FROM caja_usuarios WHERE local=$1', [local]),
        pool.query('SELECT * FROM caja_productos WHERE local IS NULL OR local=$1', [local]),
        pool.query('SELECT * FROM caja_mesas WHERE local=$1 AND NOT COALESCE(extra,false)', [local]),
        pool.query(`SELECT v.id, v.nombre, v.bodega, v.varietal, v.tipo, v.region, v.costo, v.precio_botella, v.precio_copa, v.copas_por_botella, v.activo
          FROM vinos v WHERE EXISTS (SELECT 1 FROM vino_locales l WHERE l.vino_id=v.id AND l.local=$1)`, [local]),
        pool.query('SELECT vino_id, local FROM vino_locales WHERE local=$1', [local]),
        pool.query('SELECT vino_id, local, ubicaciones FROM vino_ubicaciones WHERE local=$1', [local]).catch(() => ({ rows: [] })),
        // stock de la nube sin contar lo que subió el propio local (eso el local ya lo tiene)
        pool.query('SELECT vino_id, COALESCE(SUM(cantidad),0) AS stock FROM vino_movimientos WHERE local=$1 AND NOT (id >= $2 AND id < $3) GROUP BY vino_id', [local, off, off + RANGO]),
        pool.query('SELECT id, nombre, dni, activo FROM caja_personal').catch(() => ({ rows: [] })),
      ]);
      // factura electrónica: la clave y los certificados de ESTE local, y la autorización vigente que haya pedido la nube
      const [ac, at] = await Promise.all([
        pool.query('SELECT local, key_pem, csr_pem, alias, cert_homologacion, cert_produccion FROM caja_arca_cred WHERE local=$1', [local]).catch(() => ({ rows: [] })),
        pool.query("SELECT local, ambiente, token, sign, vence FROM caja_arca_ta WHERE local=$1 AND origen='nube' AND vence > now()", [local]).catch(() => ({ rows: [] })),
      ]);
      const out = { config: cfg.rows, usuarios: us.rows, productos: pr.rows, mesas: ms.rows, vinos: vs.rows, vino_locales: vl.rows, ubicaciones: ub.rows, stock: st.rows, personal: pe.rows, arca_cred: ac.rows, arca_ta: at.rows, hora: new Date().toISOString() };
      if (req.query.inicial) {
        // para arrancar: numeración de turnos y comandas, y las copas que quedaron abiertas
        const [t, c, cp] = await Promise.all([
          pool.query("SELECT * FROM caja_turnos WHERE local=$1 AND estado='cerrado' ORDER BY numero DESC LIMIT 1", [local]),
          pool.query('SELECT * FROM caja_cuentas WHERE local=$1 ORDER BY numero DESC NULLS LAST LIMIT 1', [local]),
          pool.query('SELECT * FROM caja_copas_abiertas WHERE local=$1', [local]),
        ]);
        out.inicial = { turno: t.rows[0] || null, cuenta: c.rows[0] || null, copas: cp.rows };
      }
      res.json(out);
    } catch (err) { console.error('sync pull:', err); res.status(500).json({ error: 'Error al preparar los datos' }); }
  });

  // lo que hizo el local: se aplica en orden, todo o nada
  app.post('/api/caja/sync/push', requireSync, async (req, res) => {
    const local = req.syncLocal;
    const cambios = Array.isArray(req.body.cambios) ? req.body.cambios : [];
    if (cambios.length > 500) return res.status(400).json({ error: 'Demasiados cambios juntos' });
    await listo;
    // si el local volvió a la nube (PC rota), lo que quedó en el servidor del local ya no se mezcla
    if (!((await config()).modo_local || []).includes(local)) return res.status(409).json({ error: `La caja de ${local} se está usando desde la nube` });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      for (const c of cambios) {
        const pk = TABLAS_PUSH[c.t];
        if (!pk) throw Object.assign(new Error('Tabla no permitida: ' + c.t), { status: 400 });
        const fila = c.op === 'd' ? c.clave : c.fila;
        if (!fila || typeof fila !== 'object') throw Object.assign(new Error('Cambio sin datos'), { status: 400 });
        // cada local solo toca lo suyo
        if (pk[0] === 'id' && c.t !== 'caja_mesas' && !enRango(local, fila.id)) throw Object.assign(new Error(`Id fuera del rango de ${local}`), { status: 400 });
        if (c.op !== 'd' && CON_LOCAL.includes(c.t) && fila.local !== local) throw Object.assign(new Error('Fila de otro local'), { status: 400 });
        if (c.t === 'caja_mesas' && !/^[WP]-X/.test(String(fila.id))) throw Object.assign(new Error('Solo se suben las mesas agregadas'), { status: 400 });
        if (c.op === 'd') {
          const cond = pk.map((k, i) => `"${k}"=$${i + 1}`).join(' AND ');
          const extra = CON_LOCAL.includes(c.t) ? ` AND local=$${pk.length + 1}` : '';
          await client.query(`DELETE FROM ${c.t} WHERE ${cond}${extra}`, [...pk.map((k) => fila[k]), ...(extra ? [local] : [])]);
        } else {
          await upsert(client, cols, c.t, pk, fila);
        }
      }
      await client.query('COMMIT');
      res.json({ ok: true, aplicados: cambios.length });
    } catch (err) {
      await client.query('ROLLBACK');
      console.error('sync push:', err.message);
      return res.status(err.status || 500).json({ error: err.message || 'Error al aplicar los cambios' });
    } finally { client.release(); }
    // el reporte de cierre sale desde la nube, una sola vez por turno, cuando ya subió todo lo del local
    // (fin = la cola del local quedó vacía con este envío)
    if (!req.body.fin) return;
    const off = OFFSET[local];
    const pend = (await pool.query(`SELECT t.id FROM caja_turnos t WHERE t.local=$1 AND t.estado='cerrado' AND t.id >= $2 AND t.id < $3
      AND NOT EXISTS (SELECT 1 FROM caja_reportes r WHERE r.turno_id=t.id)`, [local, off, off + RANGO]).catch(() => ({ rows: [] }))).rows;
    for (const { id } of pend) {
      await pool.query('INSERT INTO caja_reportes (turno_id, desde_local) VALUES ($1, true) ON CONFLICT DO NOTHING', [id]).catch(() => {});
      reporteDeCierre(id, true).catch((e) => console.error('Reporte de cierre (local):', e.message));
    }
  });

  // el local avisa que empieza a trabajar con su servidor: la caja de ese local en la nube queda de solo lectura
  app.post('/api/caja/sync/activar', requireSync, async (req, res) => {
    const local = req.syncLocal, off = OFFSET[local];
    try {
      const abiertos = (await pool.query("SELECT numero FROM caja_turnos WHERE local=$1 AND estado='abierto' AND NOT (id >= $2 AND id < $3)", [local, off, off + RANGO])).rows;
      if (abiertos.length) return res.status(409).json({ error: `En la nube hay un turno abierto de ${local} (#${abiertos[0].numero}). Cerralo antes de pasar al servidor del local.` });
      const cfg = await config();
      const lista = Array.from(new Set([...(cfg.modo_local || []), local]));
      await pool.query("INSERT INTO caja_config (clave, valor) VALUES ('modo_local',$1) ON CONFLICT (clave) DO UPDATE SET valor=EXCLUDED.valor", [JSON.stringify(lista)]);
      res.json({ ok: true, modo_local: lista });
    } catch (err) { console.error('sync activar:', err); res.status(500).json({ error: 'Error al activar' }); }
  });
}

// =====================================================================
// LOCAL
// =====================================================================
// tablas de vinos que usa la caja (la versión completa vive en la nube)
async function esquemaLocal(pool, local) {
  const off = OFFSET[local];
  await pool.query(`
    CREATE TABLE IF NOT EXISTS vinos (
      id INTEGER PRIMARY KEY, nombre TEXT NOT NULL, bodega TEXT, varietal TEXT, tipo TEXT,
      costo NUMERIC DEFAULT 0, precio_botella NUMERIC DEFAULT 0, precio_copa NUMERIC DEFAULT 0,
      copas_por_botella NUMERIC DEFAULT 5, activo BOOLEAN DEFAULT true
    );
    ALTER TABLE vinos ADD COLUMN IF NOT EXISTS region TEXT;
    CREATE TABLE IF NOT EXISTS vino_locales (vino_id INTEGER NOT NULL REFERENCES vinos(id) ON DELETE CASCADE, local TEXT NOT NULL, PRIMARY KEY (vino_id, local));
    CREATE TABLE IF NOT EXISTS vino_movimientos (
      id SERIAL PRIMARY KEY, vino_id INTEGER NOT NULL REFERENCES vinos(id) ON DELETE CASCADE, local TEXT NOT NULL, tipo TEXT NOT NULL,
      cantidad NUMERIC NOT NULL, costo_unit NUMERIC, precio_unit NUMERIC, fecha DATE NOT NULL DEFAULT CURRENT_DATE,
      nota TEXT, grupo TEXT, usuario TEXT, created_at TIMESTAMPTZ DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS sync_cola (id BIGSERIAL PRIMARY KEY, tabla TEXT NOT NULL, clave JSONB NOT NULL, created_at TIMESTAMPTZ DEFAULT now());
    CREATE TABLE IF NOT EXISTS sync_estado (clave TEXT PRIMARY KEY, valor JSONB);
    CREATE OR REPLACE FUNCTION sync_encolar() RETURNS trigger AS $$
    DECLARE r JSONB; off BIGINT := ${off};
    BEGIN
      r := to_jsonb(CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END);
      IF TG_TABLE_NAME = 'caja_copas_abiertas' THEN
        INSERT INTO sync_cola (tabla, clave) VALUES (TG_TABLE_NAME, jsonb_build_object('local', r->'local', 'vino_id', r->'vino_id'));
      ELSIF TG_TABLE_NAME = 'caja_mesas' THEN
        IF COALESCE((r->>'extra')::boolean, false) THEN INSERT INTO sync_cola (tabla, clave) VALUES (TG_TABLE_NAME, jsonb_build_object('id', r->'id')); END IF;
      ELSIF (r->>'id')::bigint >= off THEN
        INSERT INTO sync_cola (tabla, clave) VALUES (TG_TABLE_NAME, jsonb_build_object('id', r->'id'));
      END IF;
      RETURN NULL;
    END $$ LANGUAGE plpgsql;
  `);
}
// después de que la caja creó sus tablas: disparadores de la cola y numeración propia del local
async function disparadoresLocal(pool, local) {
  const off = OFFSET[local];
  for (const t of Object.keys(TABLAS_PUSH)) {
    await pool.query(`DROP TRIGGER IF EXISTS sync_${t} ON ${t}; CREATE TRIGGER sync_${t} AFTER INSERT OR UPDATE OR DELETE ON ${t} FOR EACH ROW EXECUTE FUNCTION sync_encolar()`);
  }
  for (const t of ['caja_turnos', 'caja_cuentas', 'caja_items', 'caja_pagos', 'caja_movimientos', 'vino_movimientos', 'caja_fichadas', 'caja_facturas']) {
    await pool.query(`SELECT setval(pg_get_serial_sequence('${t}','id'), GREATEST($1, (SELECT COALESCE(MAX(id),0) FROM ${t})))`, [off]);
  }
}

function iniciarLocal(pool, { local, nube, token, log = console }) {
  const off = OFFSET[local];
  const cols = columnas(pool);
  const st = { online: false, pendientes: 0, ultimo_ok: null, error: null, listo: false };
  const base = String(nube || '').replace(/\/+$/, '');
  const pedir = async (ruta, opts = {}) => {
    const ctrl = new AbortController();
    const to = setTimeout(() => ctrl.abort(), 20000);
    try {
      const r = await fetch(base + ruta, { ...opts, signal: ctrl.signal, headers: { 'content-type': 'application/json', 'x-caja-sync': token, ...(opts.headers || {}) } });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw Object.assign(new Error(j.error || 'HTTP ' + r.status), { http: r.status });
      return j;
    } finally { clearTimeout(to); }
  };

  async function bajar() {
    // antes que nada (y antes de copiar la numeración inicial), la nube pasa este local a "servidor en el local" (si queda un turno abierto allá, reintenta
    // en cada ciclo hasta que lo cierren). Si después la nube lo vuelve a tomar, no se reactiva solo.
    if (!(await pool.query("SELECT 1 FROM sync_estado WHERE clave='activo'")).rows[0]) {
      try {
        await pedir('/api/caja/sync/activar', { method: 'POST', body: JSON.stringify({ local }) });
        await pool.query("INSERT INTO sync_estado (clave, valor) VALUES ('activo', to_jsonb(now())) ON CONFLICT DO NOTHING");
      } catch (e) { log.error('No se pudo activar el servidor del local en la nube:', e.message); e.activar = true; throw e; }
    }
    const yaInicial = (await pool.query("SELECT 1 FROM sync_estado WHERE clave='inicial'")).rows[0];
    const d = await pedir(`/api/caja/sync/pull?local=${encodeURIComponent(local)}${yaInicial ? '' : '&inicial=1'}`);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      for (const c of d.config) await client.query('INSERT INTO caja_config (clave, valor) VALUES ($1,$2) ON CONFLICT (clave) DO UPDATE SET valor=EXCLUDED.valor', [c.clave, JSON.stringify(c.valor)]);
      for (const v of d.vinos) await upsert(client, cols, 'vinos', ['id'], v);
      for (const v of d.vino_locales) await upsert(client, cols, 'vino_locales', ['vino_id', 'local'], v);
      for (const u of d.ubicaciones || []) await upsert(client, cols, 'vino_ubicaciones', ['vino_id', 'local'], u);
      for (const u of d.usuarios) await upsert(client, cols, 'caja_usuarios', ['id'], u);
      for (const p of d.personal || []) await upsert(client, cols, 'caja_personal', ['id'], p);
      for (const c of d.arca_cred || []) if (c.local === local) await upsert(client, cols, 'caja_arca_cred', ['local'], c);
      for (const t of d.arca_ta || []) if (t.local === local) await upsert(client, cols, 'caja_arca_ta', ['local', 'ambiente', 'origen'], { ...t, origen: 'nube' });
      for (const p of d.productos) await upsert(client, cols, 'caja_productos', ['id'], p);
      for (const m of d.mesas) await upsert(client, cols, 'caja_mesas', ['id'], m);
      // stock que viene de la nube: una fila "nube" por vino (id negativo, no se sube)
      const stock = new Map(d.stock.map((s) => [Number(s.vino_id), s.stock]));
      for (const v of d.vino_locales) {
        const id = -Number(v.vino_id);
        await client.query(`INSERT INTO vino_movimientos (id, vino_id, local, tipo, cantidad, nota) VALUES ($1,$2,$3,'nube',$4,'Stock de la nube')
          ON CONFLICT (id) DO UPDATE SET cantidad=EXCLUDED.cantidad, created_at=now()`, [id, v.vino_id, local, stock.get(Number(v.vino_id)) || 0]);
      }
      if (d.inicial) {
        if (d.inicial.turno) await upsert(client, cols, 'caja_turnos', ['id'], d.inicial.turno);
        if (d.inicial.cuenta) {
          const cta = { ...d.inicial.cuenta };
          if (cta.turno_id && !(await client.query('SELECT 1 FROM caja_turnos WHERE id=$1', [cta.turno_id])).rows[0]) cta.turno_id = d.inicial.turno ? d.inicial.turno.id : null;
          if (cta.estado === 'abierta') cta.estado = 'cerrada';
          await upsert(client, cols, 'caja_cuentas', ['id'], cta);
        }
        for (const c of d.inicial.copas) await upsert(client, cols, 'caja_copas_abiertas', ['local', 'vino_id'], c);
        // lo que se copió de la nube para arrancar no vuelve a subir
        await client.query("DELETE FROM sync_cola WHERE tabla='caja_copas_abiertas'");
        await client.query("INSERT INTO sync_estado (clave, valor) VALUES ('inicial', to_jsonb(now()))");
      }
      await client.query('COMMIT');
    } catch (err) { await client.query('ROLLBACK'); throw err; } finally { client.release(); }
    st.listo = true;
  }

  async function subir() {
    const cola = (await pool.query('SELECT id, tabla, clave FROM sync_cola ORDER BY id LIMIT 100')).rows;
    if (!cola.length) return 0;
    // cada fila se manda una sola vez, con su estado actual, en el orden de su último cambio
    const ultimo = new Map();
    for (const c of cola) ultimo.set(c.tabla + JSON.stringify(c.clave), c);
    const cambios = [];
    for (const c of [...ultimo.values()].sort((a, b) => Number(a.id) - Number(b.id))) {
      const pk = TABLAS_PUSH[c.tabla];
      const r = (await pool.query(`SELECT * FROM ${c.tabla} WHERE ${pk.map((k, i) => `"${k}"=$${i + 1}`).join(' AND ')}`, pk.map((k) => c.clave[k]))).rows[0];
      cambios.push(r ? { t: c.tabla, op: 'u', fila: r } : { t: c.tabla, op: 'd', clave: c.clave });
    }
    // primero lo que otras filas necesitan (turnos y mesas antes que cuentas, cuentas antes que ítems)
    const orden = Object.keys(TABLAS_PUSH);
    cambios.sort((a, b) => (a.op === 'd') - (b.op === 'd') || (a.op === 'd' ? orden.indexOf(b.t) - orden.indexOf(a.t) : orden.indexOf(a.t) - orden.indexOf(b.t)));
    const fin = cola.length < 100 && !(await pool.query('SELECT 1 FROM sync_cola WHERE id > $1 LIMIT 1', [cola[cola.length - 1].id])).rows[0];
    await pedir('/api/caja/sync/push', { method: 'POST', body: JSON.stringify({ local, cambios, fin }) });
    await pool.query('DELETE FROM sync_cola WHERE id <= $1', [cola[cola.length - 1].id]);
    return cola.length;
  }

  let ocupado = false, ultimoPull = 0;
  async function ciclo() {
    if (ocupado) return;
    ocupado = true;
    try {
      if (!st.listo || Date.now() - ultimoPull > 30000) { await bajar(); ultimoPull = Date.now(); }
      while ((await subir()) > 0);
      st.online = true; st.error = null; st.bloqueado = false; st.sinActivar = false; st.ultimo_ok = new Date().toISOString();
    } catch (err) {
      st.online = false;
      st.bloqueado = err.http === 409 && !err.activar;
      st.sinActivar = !!err.activar && !!err.http;
      st.error = err.http ? err.message : 'Sin conexión con la nube';
      if (err.http) log.error('Sincronización:', err.message);
    } finally {
      st.pendientes = Number((await pool.query('SELECT COUNT(*) AS n FROM sync_cola').catch(() => ({ rows: [{ n: 0 }] }))).rows[0].n);
      ocupado = false;
    }
  }
  setInterval(ciclo, 4000).unref();
  const primero = ciclo();
  return { estado: () => ({ ...st }), ciclo, primero, offset: off };
}

module.exports = { montarNube, esquemaLocal, disparadoresLocal, iniciarLocal, OFFSET, RANGO };
