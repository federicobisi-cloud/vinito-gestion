// =====================================================================
// ---------- PRECIOS Y VINOS AUTOMÁTICOS (la planilla de costos manda) ----------
// Cada 5 minutos lee la planilla de costos de los locales de AUTO y pasa al sistema (caja) los vinos
// nuevos y los cambios de precio, costo y datos. NUNCA toca el stock (eso sigue siendo "Sincronizar").
// La carta online lee de acá: GET /api/public/carta-vinos/:local (sin costos ni stock).
//
// Cuidados:
//  · una fila se aplica recién cuando se leyó igual dos veces seguidas (para no tomar algo a medio escribir);
//  · un vino nuevo necesita tipo, etiqueta, cepa, bodega y precio;
//  · un precio vacío o con error deja el último bueno;
//  · si bajan muchos precios juntos (ej. se cortó la conexión con la planilla de Wheelwright), espera 24 hs;
//  · un vino que se saca de la planilla no se borra;
//  · solo se aplica lo que cambió en la planilla, para no pisar lo que Wheelwright tiene distinto.
// =====================================================================
const AUTO = ['Pichincha'];
const CADA = 5 * 60 * 1000;
const TIPOS = ['TINTO', 'BLANCO', 'ROSADO', 'NARANJO', 'ESPUMANTE'];
const BAJAS_JUNTAS = 20, ESPERA_BAJAS = 24 * 60 * 60 * 1000;

module.exports = function vinosAuto(app, pool, h) {
  const { norm, claveVino, plata, capitalizar, vincularLocal, leerHoja, columnasCatalogo, sheetsClient } = h;
  const skuDe = (id) => 'V' + String(id).padStart(4, '0');
  const idSku = (s) => { const m = String(s || '').trim().toUpperCase().match(/^V?0*(\d+)$/); return m ? Number(m[1]) : null; };
  const anterior = new Map(); // local -> Map(identidad de la fila -> firma de la lectura anterior)
  const bajasDesde = new Map(); // local -> desde cuándo hay muchas bajas de precio juntas
  const enCurso = new Map();

  let tabla = null; // se crea en el primer uso (en una base nueva, server.js todavía está creando `vinos`)
  const listo = () => tabla || (tabla = pool.query(`
    CREATE TABLE IF NOT EXISTS vino_planilla_filas (
      local      TEXT NOT NULL,
      vino_id    INTEGER NOT NULL REFERENCES vinos(id) ON DELETE CASCADE,
      datos      JSONB NOT NULL,          -- lo último que se aplicó de la planilla
      updated_at TIMESTAMPTZ DEFAULT now(),
      PRIMARY KEY (local, vino_id)
    )`).catch((e) => { tabla = null; throw e; }));

  function leerFilas(filas) {
    const c = columnasCatalogo(filas);
    const H = (filas[c.h] || []).map(norm);
    const kAnada = H.findIndex((x) => x === 'ANADA'), kFicha = H.indexOf('FICHA');
    const col = (f, k) => (k >= 0 && f[k] != null ? String(f[k]).trim() : '');
    const out = [];
    for (let i = c.h + 1; i < filas.length; i++) {
      const f = filas[i] || [];
      if (!col(f, c.etiqueta)) continue;
      const ficha = col(f, kFicha), anada = Number(col(f, kAnada));
      const d = {
        tipo: norm(col(f, c.tipo)), etiqueta: col(f, c.etiqueta), cepa: col(f, c.cepa), bodega: col(f, c.bodega), region: col(f, c.region),
        proveedor: col(f, c.proveedor), referente: col(f, c.referente),
        anada: anada >= 1900 && anada <= 2100 ? anada : null, ficha: /^https?:\/\/\S+$/i.test(ficha) ? ficha : '',
        costo: plata(col(f, c.costo)) || plata(col(f, c.costoAlt)), precio: plata(col(f, c.precio)),
      };
      out.push({ fila: i + 1, sku: col(f, c.sku), d });
    }
    const veces = new Map();
    for (const r of out) { const s = idSku(r.sku); if (s) veces.set(s, (veces.get(s) || 0) + 1); }
    for (const r of out) { const s = idSku(r.sku); r.id = s && veces.get(s) === 1 ? s : null; }
    return { c, filas: out };
  }

  // Completa el SKU de los vinos que no lo tienen: así, si después se corrige el nombre, es el mismo vino.
  async function escribirSkus(url, pendientes) {
    if (!pendientes.length) return 0;
    const filas = await leerHoja(url), c = columnasCatalogo(filas); // se relee: la planilla pudo reordenarse
    if (c.sku < 0 || c.sku > 25) return 0;
    const data = [];
    for (const p of pendientes) {
      const f = filas[p.fila - 1] || [];
      if (String(f[c.etiqueta] || '').trim() !== p.d.etiqueta || String(f[c.cepa] || '').trim() !== p.d.cepa || String(f[c.sku] || '').trim()) continue;
      data.push({ range: `'${filas.hoja.title.replace(/'/g, "''")}'!${String.fromCharCode(65 + c.sku)}${p.fila}`, values: [[skuDe(p.vinoId)]] });
    }
    if (data.length) await sheetsClient().spreadsheets.values.batchUpdate({ spreadsheetId: filas.hoja.id, requestBody: { valueInputOption: 'RAW', data } });
    return data.length;
  }

  async function pasar(local) {
    await listo();
    const url = ((await pool.query("SELECT url FROM vino_planillas WHERE local=$1 AND tipo='catalogo'", [local])).rows[0] || {}).url;
    if (!url) throw new Error('No está cargada la planilla de costos de ' + local);
    const { filas } = leerFilas(await leerHoja(url));
    const out = { local, leidos: filas.length, nuevos: [], cambios: 0, precios: 0, incompletos: [], skus: 0 };
    // solo lo que se leyó igual en la pasada anterior
    const antes = anterior.get(local), ahora = new Map();
    for (const r of filas) { r.ident = `${r.sku}|${r.d.tipo}|${claveVino(r.d.etiqueta, r.d.cepa, r.d.bodega)}`; ahora.set(r.ident, JSON.stringify(r.d)); }
    anterior.set(local, ahora);
    if (!antes) return { ...out, esperando: 'primera lectura' };
    const firmes = filas.filter((r) => antes.get(r.ident) === ahora.get(r.ident));

    const client = await pool.connect();
    const sinSku = [];
    try {
      await client.query('BEGIN');
      if (!(await client.query('SELECT pg_try_advisory_xact_lock(482201) AS ok')).rows[0].ok) { await client.query('ROLLBACK'); return { ...out, esperando: 'otra pasada en curso' }; }
      const vinos = (await client.query('SELECT id, nombre, varietal, bodega, tipo, clave, claves_ant, costo, precio_botella FROM vinos ORDER BY id')).rows;
      const porId = new Map(vinos.map((v) => [v.id, v])), porClave = new Map();
      for (const v of vinos) for (const k of v.claves_ant || []) porClave.set(k, v);
      for (const v of vinos) porClave.set(v.clave || claveVino(v.nombre, v.varietal, v.bodega), v);
      const aplicado = new Map((await client.query('SELECT vino_id, datos FROM vino_planilla_filas WHERE local=$1', [local])).rows.map((r) => [r.vino_id, r.datos]));
      const usados = new Set(filas.map((r) => r.id).filter((id) => id && porId.has(id)));
      const lista = [];
      for (const r of firmes) {
        const clave = claveVino(r.d.etiqueta, r.d.cepa, r.d.bodega), claveTipo = clave + '|' + r.d.tipo;
        let v = r.id ? porId.get(r.id) : null;
        if (!v) { // sin SKU: por nombre (y tipo: KAMALA cab franc tinto y rosado son vinos distintos)
          v = [porClave.get(claveTipo), porClave.get(clave)].find((x) => x && !usados.has(x.id) && (!x.tipo || norm(x.tipo) === r.d.tipo)) || null;
          if (v) usados.add(v.id);
        }
        lista.push({ r, v, clave: porClave.has(clave) && porClave.get(clave) !== v ? claveTipo : clave, prev: v && aplicado.get(v.id) });
      }
      // muchas bajas juntas: casi siempre es que no cargó la planilla de Wheelwright y quedó un precio viejo
      const bajas = lista.filter((x) => x.prev && x.r.d.precio > 0 && x.r.d.precio < x.prev.precio);
      if (bajas.length >= BAJAS_JUNTAS) {
        if (!bajasDesde.has(local)) bajasDesde.set(local, Date.now());
        if (Date.now() - bajasDesde.get(local) < ESPERA_BAJAS) { await client.query('ROLLBACK'); return { ...out, esperando: `bajaron ${bajas.length} precios juntos: se aplican si siguen así por 24 hs` }; }
      }
      bajasDesde.delete(local);

      for (const x of lista) {
        const { r, clave } = x, d = { ...r.d };
        let { v, prev } = x;
        if (!v) {
          if (!TIPOS.includes(d.tipo) || !d.cepa || !d.bodega || !(d.precio > 0)) { out.incompletos.push(`fila ${r.fila}: ${d.etiqueta}`); continue; }
          v = (await client.query(
            `INSERT INTO vinos (nombre, varietal, bodega, tipo, region, proveedor, costo, precio_botella, clave, referente)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id, tipo`,
            [d.etiqueta, d.cepa, d.bodega, capitalizar(d.tipo), d.region || null, d.proveedor || null, d.costo, d.precio, clave, d.referente || null])).rows[0];
          porClave.set(clave, v);
          out.nuevos.push(d.etiqueta);
        } else {
          if (!(d.precio > 0) && prev) d.precio = prev.precio; // vacío o con error: queda el último bueno
          if (!(d.costo > 0) && prev) d.costo = prev.costo;
          if (prev && Object.keys(d).every((k) => d[k] === prev[k])) { if (!r.sku) sinSku.push({ ...r, vinoId: v.id }); continue; }
          const cambio = (k) => prev && prev[k] !== d[k];
          const set = [], val = [];
          const poner = (campo, valor) => { val.push(valor); set.push(`${campo}=$${val.length}`); };
          if (d.precio > 0 && Number(v.precio_botella) !== d.precio) { poner('precio_botella', d.precio); out.precios++; }
          if (d.costo > 0 && (cambio('costo') || !(Number(v.costo) > 0))) poner('costo', d.costo);
          if (cambio('etiqueta') || cambio('cepa') || cambio('bodega') || cambio('tipo')) {
            poner('nombre', d.etiqueta); poner('varietal', d.cepa || null); poner('bodega', d.bodega || null);
            if (TIPOS.includes(d.tipo)) poner('tipo', capitalizar(d.tipo));
            if (v.clave !== clave) {
              if (v.clave) { val.push(v.clave); set.push(`claves_ant=array_append(array_remove(COALESCE(claves_ant,'{}'), $${val.length}), $${val.length})`); }
              poner('clave', clave);
            }
          }
          for (const [k, campo] of [['region', 'region'], ['proveedor', 'proveedor'], ['referente', 'referente']]) if (cambio(k) && d[k]) poner(campo, d[k]);
          if (set.length) { val.push(v.id); await client.query(`UPDATE vinos SET ${set.join(', ')}, updated_at=now() WHERE id=$${val.length}`, val); out.cambios++; }
        }
        await vincularLocal(client, v.id, local);
        await client.query(`INSERT INTO vino_planilla_filas (local, vino_id, datos) VALUES ($1,$2,$3)
          ON CONFLICT (local, vino_id) DO UPDATE SET datos=EXCLUDED.datos, updated_at=now()`, [local, v.id, JSON.stringify(d)]);
        if (!r.sku) sinSku.push({ ...r, vinoId: v.id });
      }
      await client.query('COMMIT');
    } catch (err) { await client.query('ROLLBACK'); throw err; } finally { client.release(); }
    try { out.skus = await escribirSkus(url, sinSku); } catch (e) { console.error(`SKU en costos ${local}:`, e.message); }
    if (out.nuevos.length || out.cambios || out.skus) console.log('Vinos automáticos:', JSON.stringify(out));
    return out;
  }
  function pasada(local) { // nunca dos a la vez
    if (!enCurso.has(local)) enCurso.set(local, pasar(local).finally(() => enCurso.delete(local)));
    return enCurso.get(local);
  }

  // Vinos y precios para la carta online. Público: lo mismo que muestra la carta (sin costos ni stock).
  app.get('/api/public/carta-vinos/:local', async (req, res) => {
    const local = AUTO.find((l) => l.toLowerCase() === String(req.params.local).toLowerCase());
    if (!local) return res.status(404).json({ error: 'Local inválido' });
    try {
      await listo();
      const r = await pool.query('SELECT vino_id, datos FROM vino_planilla_filas WHERE local=$1 ORDER BY vino_id', [local]);
      res.set('Cache-Control', 'public, max-age=30');
      res.json({ local, vinos: r.rows.map(({ vino_id, datos: d }) => ({ sku: skuDe(vino_id), tipo: d.tipo, etiqueta: d.etiqueta, cepa: d.cepa, bodega: d.bodega, region: d.region, anada: d.anada, ficha: d.ficha, precio: d.precio > 0 ? d.precio : null })) });
    } catch (err) { console.error(err); res.status(500).json({ error: 'Error' }); }
  });

  if (process.env.GOOGLE_CREDENTIALS) {
    const todas = () => AUTO.forEach((l) => pasada(l).then((r) => { if (r.esperando && r.esperando.startsWith('bajaron')) console.warn('Vinos automáticos:', r.esperando); })
      .catch((e) => console.error(`Vinos automáticos ${l}:`, e.message)));
    setTimeout(todas, 30 * 1000).unref();
    setTimeout(todas, 90 * 1000).unref(); // segunda lectura enseguida después de arrancar
    setInterval(todas, CADA).unref();
  }
  return { pasada };
};
