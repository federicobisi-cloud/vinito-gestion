// =====================================================================
// ---------- VINOS NUEVOS EN PICHINCHA (traslados Wheelwright → Pichincha) ----------
// Cuando se traslada un vino que Pichincha no tenía, se agrega solo en:
//   1) "VINOS VINITO PICHINCHA costos": datos, costo y precio copiados de la planilla de Wheelwright
//   2) "Stock Vinos VINITO PICHINCHA", pestaña con la fecha más nueva: las botellas van a la columna
//      RECIENTE W A P (si no existe se crea), hasta que en el próximo conteo se ubiquen en su sector.
// Cada traslado se procesa UNA vez (tabla vino_traslados_planilla): si después alguien borra la fila
// a propósito no se vuelve a agregar, y si falla la escritura se reintenta en la próxima pasada.
// Nunca se escribe en las columnas que se llenan solas (CLAVE) ni sobre una fila con datos.
// =====================================================================
const COL_RECIENTE = 'RECIENTE W A P';
// mismos colores que usan las planillas de stock (columna CEPA)
const COLOR_TIPO = {
  TINTO: [0.95686275, 0.7607843, 0.7607843], BLANCO: [1, 0.9529412, 0.6901961], NARANJO: [1, 0.84705883, 0.69411767],
  ESPUMANTE: [0.8039216, 0.92156863, 0.77254903], ROSADO: [0.9764706, 0.81960785, 0.8784314],
};

module.exports = function trasladosPlanillas(pool, h) {
  const { num, norm, claveVino, plata, parseSheetUrl, leerHoja, leerLibro, leerPestanas, columnasCatalogo, columnasStock, pestanasDeConteo, sheetsClient } = h;
  const skuDe = (id) => 'V' + String(id).padStart(4, '0');
  const cel = (f, k) => (k >= 0 && f && f[k] != null ? String(f[k]).trim() : '');
  const idSku = (s) => { const m = String(s || '').trim().toUpperCase().match(/^V?0*(\d+)$/); return m ? Number(m[1]) : null; };
  const comillas = (t) => `'${t.replace(/'/g, "''")}'`;
  function letra(k) { let s = ''; for (let n = k + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s; return s; }

  const listo = pool.query(`
    CREATE TABLE IF NOT EXISTS vino_traslados_planilla (
      clave     TEXT PRIMARY KEY,
      vino_id   INTEGER NOT NULL,
      fecha     DATE,
      costos    BOOLEAN NOT NULL DEFAULT false,
      stock     BOOLEAN NOT NULL DEFAULT false,
      hoja      TEXT,                          -- pestaña de conteo donde se agregó (NULL = el vino ya estaba)
      cantidad  NUMERIC NOT NULL DEFAULT 0,    -- botellas que el sistema puso en RECIENTE W A P
      created_at TIMESTAMPTZ DEFAULT now()
    )`).catch((e) => console.error('Error creando vino_traslados_planilla:', e.message));

  // fila de un vino en una planilla: por SKU (si está una sola vez) o por etiqueta + cepa + bodega (y tipo, si la planilla lo tiene)
  function buscarFila(filas, desde, c, v) {
    const clavesV = new Set([v.clave, claveVino(v.nombre, v.varietal, v.bodega), ...(v.claves_ant || [])].filter(Boolean));
    let porNombre = null;
    for (let i = desde; i < filas.length; i++) {
      const f = filas[i] || [];
      const id = idSku(cel(f, c.sku));
      if (id === v.id) return { fila: i + 1, f };
      if (id || !cel(f, c.etiqueta) || porNombre) continue; // con otro SKU es otro vino, aunque se llame igual
      const k = claveVino(cel(f, c.etiqueta), cel(f, c.cepa), cel(f, c.bodega)), t = norm(cel(f, c.tipo));
      if ((clavesV.has(k) || clavesV.has(k + '|' + t)) && (!t || !v.tipo || norm(v.tipo) === t)) porNombre = { fila: i + 1, f };
    }
    return porNombre;
  }
  function ultimaFila(filas, desde, kEtiqueta) { // última fila (1..n) con etiqueta
    for (let i = filas.length - 1; i >= desde; i--) if (cel(filas[i], kEtiqueta)) return i + 1;
    return desde;
  }

  // ---------- planilla de costos ----------
  // Devuelve cuántos vinos agregó (los que ya estaban no se tocan).
  async function agregarACostos(vinos, planillas) {
    const urlDe = (l) => (planillas.find((r) => r.local === l && r.tipo === 'catalogo') || {}).url;
    const urlW = urlDe('Wheelwright'), urlP = urlDe('Pichincha');
    if (!urlW || !urlP) throw new Error('Faltan las planillas de costos de Wheelwright o de Pichincha');
    const fp = await leerHoja(urlP), cp = columnasCatalogo(fp);
    const faltan = [];
    for (const v of vinos) if (!faltan.includes(v) && !buscarFila(fp, cp.h + 1, cp, v)) faltan.push(v);
    if (!faltan.length) return 0;
    const fw = await leerHoja(urlW), cw = columnasCatalogo(fw);
    const H = (fp[cp.h] || []).map(norm), HW = (fw[cw.h] || []).map(norm);
    const kClave = H.indexOf('CLAVE'), kBase = H.findIndex((x) => x.startsWith('BASE'));
    const kAum = H.indexOf('AUMENTO') >= 0 ? H.indexOf('AUMENTO') + 1 : -1; // el % está en la celda de al lado
    const aumento = kAum > 0 ? num(cel(fp[cp.h], kAum).replace('%', '').replace(',', '.')) / 100 : 0;
    const kWClave = HW.indexOf('CLAVE'), idW = parseSheetUrl(urlW).id, hojaW = comillas(fw.hoja.title);
    const n = (s) => { const x = String(s).replace(/\./g, '').replace(',', '.'); return s !== '' && Number.isFinite(Number(x)) ? Number(x) : s; };
    const titulo = comillas(fp.hoja.title);
    let fila = ultimaFila(fp, cp.h + 1, cp.etiqueta);
    const data = [];
    for (const v of faltan) {
      fila++;
      const w = buscarFila(fw, cw.h + 1, cw, v), f = w && w.f;
      const costo = (f && (plata(cel(f, cw.costo)) || plata(cel(f, cw.costoAlt)))) || num(v.costo);
      const precio = (f && plata(cel(f, cw.precio))) || num(v.precio_botella);
      const val = {
        [cp.tipo]: (f && cel(f, cw.tipo)) || String(v.tipo || '').toUpperCase(),
        [cp.etiqueta]: (f && cel(f, cw.etiqueta)) || v.nombre,
        [cp.cepa]: (f && cel(f, cw.cepa)) || v.varietal || '',
        [cp.bodega]: (f && cel(f, cw.bodega)) || v.bodega || '',
        [cp.referente]: (f && cel(f, cw.referente)) || v.referente || '',
        [cp.region]: (f && cel(f, cw.region)) || v.region || '',
        [cp.proveedor]: (f && cel(f, cw.proveedor)) || v.proveedor || '',
        [cp.sku]: skuDe(v.id),
      };
      H.forEach((t, k) => {
        if (!t || val[k] !== undefined || k === kClave || k === cp.precio || k === kBase || t === 'AUMENTO' || k === kAum) return;
        if (t.startsWith('COSTO')) { val[k] = costo || ''; return; }
        const kw = HW.indexOf(t); // PPT, FICHA, MARGEN… las que tienen el mismo título en las dos planillas
        if (f && kw >= 0) val[k] = n(cel(f, kw));
      });
      if (cp.precio >= 0) {
        if (kBase >= 0 && kClave >= 0 && kAum > 0 && kWClave >= 0) {
          // misma fórmula que el resto: toma el precio de Wheelwright; si allá no está, precio base + aumento
          if (precio) val[kBase] = Math.floor(precio / (1 + aumento));
          const R = letra(kBase) + fila, Q = letra(kClave) + fila, C = letra(cp.etiqueta) + fila, U = `$${letra(kAum)}$${cp.h + 1}`;
          const imp = (k) => `IMPORTRANGE("${idW}";"${hojaW.replace(/^'(\w+)'$/, '$1')}!${letra(k)}${cw.h + 2}:${letra(k)}")`;
          val[cp.precio] = `=IF(${R}="";"";IF(UPPER(TRIM(${C}))="VINITO";25000;IFERROR(INDEX(${imp(cw.precio)};MATCH(${Q};${imp(kWClave)};0))*1;CEILING(${R}*(1+${U});500))))`;
        } else val[cp.precio] = precio || '';
      }
      for (const [k, x] of Object.entries(val)) {
        if (Number(k) < 0 || x === '' || x == null) continue;
        // un texto que empieza con = + - @ no se escribe como fórmula (las fórmulas son solo las de acá)
        const seguro = typeof x === 'string' && Number(k) !== cp.precio && /^[=+\-@]/.test(x) ? "'" + x : x;
        data.push({ range: `${titulo}!${letra(Number(k))}${fila}`, values: [[seguro]] });
      }
    }
    await sheetsClient().spreadsheets.values.batchUpdate({ spreadsheetId: fp.hoja.id, requestBody: { valueInputOption: 'USER_ENTERED', data } });
    return faltan.length;
  }

  // ---------- planilla de stock ----------
  async function leerConteoNuevo(libro, conteo) {
    const filas = (await leerPestanas(libro.id, [conteo.title]))[conteo.title] || [];
    const enc = columnasStock(filas);
    if (!enc || enc.cols.etiqueta < 0) throw new Error(`La pestaña ${conteo.title} de stock no tiene las columnas ETIQUETA y STOCK`);
    return { filas, h: enc.h, cols: enc.cols };
  }
  // items: [{ v, cantidad }] · suma (o resta, si se corrigió el traslado) en RECIENTE W A P; agrega la fila si falta
  async function agregarAStock(items, libro, conteo) {
    const sheets = sheetsClient();
    let t = await leerConteoNuevo(libro, conteo);
    let kRec = (t.filas[t.h] || []).map(norm).indexOf(COL_RECIENTE);
    if (kRec < 0) {
      // se inserta ANTES de la última ubicación: así las sumas =SUM(D:H) se estiran solas y la incluyen
      const ub = t.cols.ubic;
      if (ub.length < 2) throw new Error(`La pestaña ${conteo.title} no tiene columnas de ubicación`);
      kRec = ub[ub.length - 1].k;
      await sheets.spreadsheets.batchUpdate({ spreadsheetId: libro.id, requestBody: { requests: [
        { insertDimension: { range: { sheetId: conteo.sheetId, dimension: 'COLUMNS', startIndex: kRec, endIndex: kRec + 1 }, inheritFromBefore: true } },
        { updateCells: { start: { sheetId: conteo.sheetId, rowIndex: t.h, columnIndex: kRec }, rows: [{ values: [{ userEnteredValue: { stringValue: COL_RECIENTE } }] }], fields: 'userEnteredValue' } },
      ] } });
      t = await leerConteoNuevo(libro, conteo);
    }
    const { filas, h: hi, cols } = t;
    const kIni = cols.ubic[0].k, kFin = cols.ubic[cols.ubic.length - 1].k;
    const celda = (k, fila, v) => ({ updateCells: { start: { sheetId: conteo.sheetId, rowIndex: fila - 1, columnIndex: k },
      rows: [{ values: [{ userEnteredValue: typeof v === 'number' ? { numberValue: v } : String(v).startsWith('=SUM(') ? { formulaValue: v } : { stringValue: String(v) } }] }], fields: 'userEnteredValue' } });
    const reqs = [], nuevos = [];
    for (const it of items) {
      const ya = buscarFila(filas, hi + 1, cols, it.v);
      if (ya) {
        const val = Math.max(0, num(cel(ya.f, kRec).replace(',', '.')) + it.cantidad);
        reqs.push(celda(kRec, ya.fila, val));
      } else if (it.cantidad > 0) nuevos.push(it);
    }
    if (nuevos.length) {
      const ult = ultimaFila(filas, hi + 1, cols.etiqueta);
      // filas nuevas justo debajo del último vino (la fila de totales baja)
      reqs.push({ insertDimension: { range: { sheetId: conteo.sheetId, dimension: 'ROWS', startIndex: ult, endIndex: ult + nuevos.length }, inheritFromBefore: true } });
      nuevos.forEach((it, i) => {
        const fila = ult + 1 + i, v = it.v;
        if (cols.tipo >= 0) reqs.push(celda(cols.tipo, fila, String(v.tipo || '').toUpperCase()));
        reqs.push(celda(cols.etiqueta, fila, v.nombre));
        if (cols.cepa >= 0) reqs.push(celda(cols.cepa, fila, v.varietal || ''));
        if (cols.bodega >= 0) reqs.push(celda(cols.bodega, fila, v.bodega || ''));
        if (cols.sku >= 0) reqs.push(celda(cols.sku, fila, skuDe(v.id)));
        reqs.push(celda(kRec, fila, it.cantidad));
        reqs.push(celda(cols.stock, fila, `=SUM(${letra(kIni)}${fila}:${letra(kFin)}${fila})`));
        const c = COLOR_TIPO[norm(v.tipo)];
        if (c && cols.cepa >= 0) reqs.push({ repeatCell: { range: { sheetId: conteo.sheetId, startRowIndex: fila - 1, endRowIndex: fila, startColumnIndex: cols.cepa, endColumnIndex: cols.cepa + 1 },
          cell: { userEnteredFormat: { backgroundColor: { red: c[0], green: c[1], blue: c[2] } } }, fields: 'userEnteredFormat.backgroundColor' } });
      });
      // la fila de totales (la que sigue al último vino, sin nombre y con números) vuelve a sumar todas las filas
      const tot = filas[ult] || [];
      if (!cel(tot, cols.etiqueta) && !cel(tot, cols.sku) && cel(tot, cols.stock) !== '') {
        for (let k = kIni; k <= cols.stock; k++) {
          if (k !== cols.stock && !cols.ubic.some((u) => u.k === k)) continue;
          reqs.push(celda(k, ult + nuevos.length + 1, `=SUM(${letra(k)}${hi + 2}:${letra(k)}${ult + nuevos.length})`));
        }
      }
    }
    if (reqs.length) await sheets.spreadsheets.batchUpdate({ spreadsheetId: libro.id, requestBody: { requests: reqs } });
    return nuevos.length;
  }

  // traslados: [{ clave, v (fila de vinos), cantidad, fecha 'YYYY-MM-DD' }] con la cantidad total de cada traslado
  async function procesar(traslados, planillas) {
    await listo;
    const out = { enCostos: [], enStock: [], errores: [], hoja: null };
    if (!traslados.length) return out;
    const prev = new Map((await pool.query('SELECT clave, costos, stock, hoja, cantidad FROM vino_traslados_planilla WHERE clave = ANY($1::text[])', [traslados.map((t) => t.clave)])).rows.map((r) => [r.clave, r]));
    const guardar = (t, campos) => {
      const k = Object.keys(campos);
      return pool.query(`INSERT INTO vino_traslados_planilla (clave, vino_id, fecha, ${k.join(', ')}) VALUES ($1,$2,$3,${k.map((_, i) => '$' + (i + 4)).join(',')})
        ON CONFLICT (clave) DO UPDATE SET ${k.map((x) => `${x}=EXCLUDED.${x}`).join(', ')}`, [t.clave, t.v.id, t.fecha, ...Object.values(campos)]);
    };
    // 1) costos
    const pc = traslados.filter((t) => t.cantidad > 0 && !(prev.get(t.clave) || {}).costos);
    if (pc.length) {
      try {
        const unicos = [...new Map(pc.map((t) => [t.v.id, t.v])).values()];
        const n = await agregarACostos(unicos, planillas);
        for (const t of pc) await guardar(t, { costos: true });
        if (n) out.enCostos.push(n);
      } catch (e) { out.errores.push('Planilla de costos: ' + e.message); }
    }
    // 2) stock: traslados sin procesar, o corregidos después de haber agregado el vino
    const ps = traslados.filter((t) => { const p = prev.get(t.clave); return !p || !p.stock || (p.hoja && num(p.cantidad) !== t.cantidad); });
    if (ps.length) {
      try {
        const url = (planillas.find((r) => r.local === 'Pichincha' && r.tipo === 'stock') || {}).url;
        if (!url) throw new Error('no hay planilla de stock de Pichincha configurada');
        const libro = await leerLibro(url);
        const conteo = pestanasDeConteo(libro.hojas).pop(); // la pestaña con la fecha más nueva
        if (!conteo) throw new Error('no encontré ninguna pestaña con fecha');
        out.hoja = conteo.title;
        const gid = parseSheetUrl(url).gid;
        if (gid != null && gid !== conteo.sheetId) out.aviso = `La sincronización de Pichincha no apunta a la pestaña más nueva (${conteo.title}): cambiá el link en Planillas`;
        const { filas, h: hi, cols } = await leerConteoNuevo(libro, conteo);
        // vinos que el sistema agregó en esta pestaña: los traslados siguientes del mismo vino también se suman
        const mios = new Set((await pool.query('SELECT DISTINCT vino_id FROM vino_traslados_planilla WHERE hoja=$1 AND fecha >= $2', [conteo.title, conteo.fecha])).rows.map((r) => r.vino_id));
        const poner = new Map(), despues = [];
        for (const t of ps) {
          const p = prev.get(t.clave), esta = !!buscarFila(filas, hi + 1, cols, t.v);
          if (p && p.stock) { // corrección: solo si sigue siendo la misma pestaña y la fila sigue ahí
            if (p.hoja === conteo.title && esta) poner.set(t.v.id, { v: t.v, cantidad: ((poner.get(t.v.id) || {}).cantidad || 0) + t.cantidad - num(p.cantidad) });
            despues.push([t, { stock: true, cantidad: t.cantidad, hoja: p.hoja }]);
          } else if (t.fecha >= conteo.fecha && t.cantidad > 0 && (!esta || mios.has(t.v.id))) {
            poner.set(t.v.id, { v: t.v, cantidad: ((poner.get(t.v.id) || {}).cantidad || 0) + t.cantidad });
            despues.push([t, { stock: true, cantidad: t.cantidad, hoja: conteo.title }]);
          } else despues.push([t, { stock: true, cantidad: 0, hoja: null }]); // ya lo tenía, o es anterior al último conteo
        }
        const items = [...poner.values()].filter((x) => x.cantidad);
        if (items.length) out.enStock.push(await agregarAStock(items, libro, conteo));
        for (const [t, c] of despues) await guardar(t, c);
      } catch (e) { out.errores.push('Planilla de stock: ' + e.message); }
    }
    return out;
  }

  // Botellas que el sistema agregó a una pestaña de conteo DESPUÉS de ese conteo: no son parte de lo contado
  // (si no, el traslado se contaría dos veces en el consumo). → Map 'pestaña|vino_id' → botellas
  async function agregadasDespuesDelConteo(conteos) {
    await listo;
    const fechas = new Map(conteos.map((c) => [c.title, c.fecha]));
    const r = await pool.query(`SELECT hoja, vino_id, cantidad, to_char(fecha,'YYYY-MM-DD') AS fecha FROM vino_traslados_planilla
      WHERE hoja IS NOT NULL AND clave NOT LIKE 'mov|%'`); // las transferencias cargadas a mano no están en la planilla de traslados
    const m = new Map();
    for (const x of r.rows) {
      if (!fechas.has(x.hoja) || !(x.fecha > fechas.get(x.hoja))) continue;
      const k = x.hoja + '|' + x.vino_id;
      m.set(k, (m.get(k) || 0) + num(x.cantidad));
    }
    return m;
  }

  return { procesar, agregadasDespuesDelConteo, listo };
};
module.exports.COL_RECIENTE = COL_RECIENTE;
