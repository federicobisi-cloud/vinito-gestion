// Reporte de cierre de turno para los socios (se envía por mail; el cajero nunca lo ve).
// armarReporte() junta todo lo del turno y devuelve { asunto, html, datos }.
// enviarMail() lo manda por SMTP (Gmail u otro) con las variables SMTP_USER y SMTP_PASS.

const TZ = 'America/Argentina/Buenos_Aires';
const n = (v) => { const x = Number(v); return isFinite(x) ? x : 0; };
const plata = (v) => (n(v) < 0 ? '− ' : '') + '$ ' + Math.abs(Math.round(n(v))).toLocaleString('es-AR');
const pct = (v) => (isFinite(v) ? (Math.round(v * 10) / 10).toLocaleString('es-AR') : '0') + '%';
const hora = (d) => d ? new Date(d).toLocaleTimeString('es-AR', { timeZone: TZ, hour: '2-digit', minute: '2-digit' }) : '—';
const fecha = (d) => d ? new Date(d).toLocaleDateString('es-AR', { timeZone: TZ, weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }) : '';
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

async function armarReporte(pool, turnoId, h) {
  const { totales, servicioUnit, config, OPERACIONES, MEDIOS_TARJETA } = h;
  const t = (await pool.query('SELECT * FROM caja_turnos WHERE id=$1', [turnoId])).rows[0];
  if (!t) throw new Error('Turno no encontrado');
  const cfg = await config();
  const srv = servicioUnit(cfg, t.franja);
  const comisionPct = n(cfg.comision_tarjeta);

  const cuentas = (await pool.query(`SELECT c.*, m.nombre || COALESCE(' · Mesa ' || c.alias, '') AS mesa FROM caja_cuentas c LEFT JOIN caja_mesas m ON m.id=c.mesa_id
    WHERE c.cerrada_turno_id=$1 ORDER BY c.cerrada_at`, [t.id])).rows;
  const ids = cuentas.map((c) => c.id);
  const items = ids.length ? (await pool.query('SELECT * FROM caja_items WHERE cuenta_id = ANY($1::int[]) AND anulado_at IS NULL ORDER BY id', [ids])).rows : [];
  const pagosCta = ids.length ? (await pool.query('SELECT cuenta_id, medio, monto, comision_pct FROM caja_pagos WHERE cuenta_id = ANY($1::int[])', [ids])).rows : [];
  const pagos = (await pool.query('SELECT medio, monto, comision_pct FROM caja_pagos WHERE turno_id=$1', [t.id])).rows;
  const movs = (await pool.query('SELECT * FROM caja_movimientos WHERE turno_id=$1 ORDER BY id', [t.id])).rows;
  const cupones = (await pool.query(`SELECT p.created_at, p.medio, p.monto, p.cupon, m.nombre || COALESCE(' · Mesa ' || c.alias, '') AS mesa
    FROM caja_pagos p JOIN caja_cuentas c ON c.id=p.cuenta_id LEFT JOIN caja_mesas m ON m.id=c.mesa_id
    WHERE p.turno_id=$1 AND COALESCE(p.cupon,'') <> '' ORDER BY p.medio, p.id`, [t.id]).catch(() => ({ rows: [] }))).rows;
  const anul = (await pool.query(`SELECT i.*, m.nombre AS mesa_actual FROM caja_items i JOIN caja_cuentas c ON c.id=i.cuenta_id
    LEFT JOIN caja_mesas m ON m.id=c.mesa_id WHERE i.anulado_turno_id=$1 ORDER BY i.anulado_at`, [t.id])).rows;
  const facturas = ids.length ? (await pool.query(`SELECT f.*, m.nombre || COALESCE(' · Mesa ' || c.alias, '') AS mesa FROM caja_facturas f JOIN caja_cuentas c ON c.id=f.cuenta_id
    LEFT JOIN caja_mesas m ON m.id=c.mesa_id WHERE f.cuenta_id = ANY($1::int[]) AND f.estado IN ('emitida','pendiente') ORDER BY f.id`, [ids]).catch(() => ({ rows: [] }))).rows : [];
  const facturado = facturas.filter((f) => f.estado === 'emitida').reduce((a, f) => a + n(f.total), 0);
  const pasan = (await pool.query(`SELECT c.*, m.nombre || COALESCE(' · Mesa ' || c.alias, '') AS mesa FROM caja_cuentas c LEFT JOIN caja_mesas m ON m.id=c.mesa_id
    WHERE c.local=$1 AND c.estado='abierta' ORDER BY c.id`, [t.local])).rows;

  // ---- ventas (mesas cobradas) ----
  const vinos = new Map(), resto = new Map(), copas = { cant: 0, ingreso: 0 };
  let ventasCarta = 0, descuentos = 0, servicio = 0, ventasNetas = 0, cubiertos = 0, mesas = 0, comisionTotal = 0;
  const desc = { vinos: 0, platos: 0, total: 0 }, descMesas = [], porMozo = new Map(), notasCredito = [];
  const internos = [], copasAbiertas = new Map();
  for (const c of cuentas) {
    const its = items.filter((i) => i.cuenta_id === c.id);
    if (c.estado === 'copa') {
      its.forEach((i) => {
        const a = copasAbiertas.get(i.nombre) || { nombre: i.nombre.replace(/ · Botella para copas$/, ''), cant: 0, costo: 0 };
        a.cant += i.cantidad; a.costo += n(i.costo_unit) * i.cantidad; copasAbiertas.set(i.nombre, a);
      });
      continue;
    }
    if (c.estado === 'interna') {
      internos.push({ persona: c.interno_persona, tipo: c.interno_tipo, mesa: c.mesa, hora: c.cerrada_at,
        detalle: its.map((i) => `${i.cantidad} × ${i.nombre}`).join(', '),
        carta: its.reduce((a, i) => a + n(i.precio) * i.cantidad, 0), costo: its.reduce((a, i) => a + n(i.costo_unit) * i.cantidad, 0) });
      continue;
    }
    if (c.estado !== 'cobrada') continue;
    const tot = totales(c, its, srv);
    mesas++; cubiertos += n(c.cubiertos);
    { const k = c.mozo || 'Sin asignar', pm = porMozo.get(k) || { mozo: k, mesas: 0, cub: 0, ventas: 0, desc: 0 }; pm.mesas++; pm.cub += n(c.cubiertos); pm.ventas += tot.total; pm.desc += tot.desc_vinos_monto + tot.desc_resto_monto + tot.desc_total_monto; porMozo.set(k, pm); }
    ventasCarta += tot.vinos + tot.resto; servicio += tot.servicio; ventasNetas += tot.total;
    const d = tot.desc_vinos_monto + tot.desc_resto_monto + tot.desc_total_monto;
    descuentos += d; desc.vinos += tot.desc_vinos_monto; desc.platos += tot.desc_resto_monto; desc.total += tot.desc_total_monto;
    if (d) descMesas.push({ mozo: c.mozo, mesa: c.mesa, hora: c.cerrada_at, por: c.cerrada_por, vinos: n(c.desc_vinos), platos: n(c.desc_resto), total: n(c.desc_total), monto: d });
    if (tot.nc_monto) notasCredito.push({ mesa: c.mesa, hora: c.nc_at || c.cerrada_at, por: c.nc_por || c.cerrada_por, mozo: c.mozo, motivo: c.nc_motivo, monto: tot.nc_monto });
    const comCta = pagosCta.filter((p) => p.cuenta_id === c.id).reduce((a, p) => a + n(p.monto) * n(p.comision_pct) / 100, 0);
    comisionTotal += comCta;
    // cada línea con su parte de descuento y de comisión de tarjeta
    // la nota de crédito baja en la misma proporción lo cobrado de cada línea
    const baseNc = tot.total + tot.nc_monto - tot.servicio, fnc = tot.nc_monto && baseNc > 0 ? Math.max(0, 1 - tot.nc_monto / baseNc) : 1;
    const fv = (1 - n(c.desc_vinos) / 100) * (1 - n(c.desc_total) / 100) * fnc, fr = (1 - n(c.desc_resto) / 100) * (1 - n(c.desc_total) / 100) * fnc;
    for (const i of its) {
      const esVino = i.tipo === 'vino_botella' || i.categoria === 'Vinos por copa';
      const neto = n(i.precio) * i.cantidad * (esVino ? fv : fr);
      const com = tot.total ? comCta * neto / tot.total : 0;
      if (i.tipo === 'vino_botella') {
        const k = i.ref_id, v = vinos.get(k) || { nombre: i.nombre.replace(/ · Botella$/, ''), cant: 0, carta: 0, neto: 0, costo: 0, com: 0 };
        v.cant += i.cantidad; v.carta += n(i.precio) * i.cantidad; v.neto += neto; v.costo += n(i.costo_unit) * i.cantidad; v.com += com; vinos.set(k, v);
      } else if (i.categoria === 'Vinos por copa') {
        copas.cant += i.cantidad; copas.ingreso += neto; copas.com = (copas.com || 0) + com;
      } else {
        const k = i.categoria || 'Otros', r = resto.get(k) || { categoria: k, cant: 0, neto: 0, costo: 0, com: 0, productos: new Map() };
        r.cant += i.cantidad; r.neto += neto; r.costo += n(i.costo_unit) * i.cantidad; r.com += com;
        r.productos.set(i.nombre, (r.productos.get(i.nombre) || 0) + i.cantidad); resto.set(k, r);
      }
    }
  }
  const vinosArr = [...vinos.values()].sort((a, b) => b.neto - a.neto);
  const restoArr = [...resto.values()].sort((a, b) => b.neto - a.neto);
  const abiertasArr = [...copasAbiertas.values()];
  const costoVinos = vinosArr.reduce((a, v) => a + v.costo, 0);
  const costoCopas = abiertasArr.reduce((a, v) => a + v.costo, 0);
  const costoResto = restoArr.reduce((a, r) => a + r.costo, 0);
  const costoTotal = costoVinos + costoCopas + costoResto;
  const ganancia = ventasNetas - costoTotal - comisionTotal;

  // ---- medios de pago ----
  const medios = new Map();
  pagos.forEach((p) => { const m = medios.get(p.medio) || { medio: p.medio, monto: 0, com: 0, n: 0 }; m.monto += n(p.monto); m.com += n(p.monto) * n(p.comision_pct) / 100; m.n++; medios.set(p.medio, m); });
  const mediosArr = [...medios.values()].sort((a, b) => b.monto - a.monto);
  const cobrado = mediosArr.reduce((a, m) => a + m.monto, 0);

  // ---- caja ----
  const cambioInicial = n(t.cambio_inicial);
  const efectivoVentas = n((medios.get('Efectivo') || {}).monto);
  const movsArr = movs.filter((m) => m.tipo !== 'cambio').map((m) => ({ ...m, op: OPERACIONES[m.tipo] || { nombre: m.tipo, signo: 1 } }));
  const billetes = t.billetes || {};
  const contado = n(t.contado), esperado = n(t.esperado), dif = contado - esperado;

  // ---- negativos ----
  const negativos = anul.map((i) => ({ hora: i.anulado_at, mesa: i.anulado_mesa || i.mesa_actual, producto: i.nombre, cant: i.cantidad,
    importe: n(i.precio) * i.cantidad, motivo: i.anulado_motivo, por: i.anulado_por, cargo: i.cargado_por }));
  const negTotal = negativos.reduce((a, x) => a + x.importe, 0);

  const pasanArr = [];
  for (const c of pasan) {
    const its = (await pool.query('SELECT * FROM caja_items WHERE cuenta_id=$1 AND anulado_at IS NULL', [c.id])).rows;
    pasanArr.push({ mesa: c.mesa, total: totales(c, its, srv).total });
  }

  const ncTotal = notasCredito.reduce((a, x) => a + x.monto, 0);
  const datos = { t, notasCredito, ncTotal, mesas, cubiertos, ventasCarta, descuentos, servicio, ventasNetas, comisionTotal, costoTotal, ganancia, cobrado,
    costoVinos, costoCopas, costoResto, internos, negativos, negTotal, contado, esperado, dif };

  // ---------- HTML ----------
  const C = { ink: '#1E1A1A', mut: '#6B625D', line: '#ECE6DF', wine: '#7A1F35', wineL: '#F6E9EC', ok: '#3D4A22', okL: '#EEF2E6', bad: '#9A3412', badL: '#FCEDE7', bg: '#F6F3EE' };
  const th = (s, r) => `<th style="text-align:${r ? 'right' : 'left'};font-size:11px;text-transform:uppercase;letter-spacing:.04em;color:${C.mut};padding:6px 8px;border-bottom:1px solid ${C.line};font-weight:600">${s}</th>`;
  const td = (s, r, extra = '') => `<td style="text-align:${r ? 'right' : 'left'};padding:7px 8px;border-bottom:1px solid ${C.line};font-size:13px;vertical-align:top;${r ? 'white-space:nowrap;' : ''}${extra}">${s}</td>`;
  const tabla = (cab, filas, pie) => `<table role="presentation" cellspacing="0" cellpadding="0" style="width:100%;border-collapse:collapse;margin:4px 0 6px">
    <tr>${cab.map(([s, r]) => th(s, r)).join('')}</tr>${filas.join('')}${pie ? `<tr>${pie.map(([s, r]) => `<td style="text-align:${r ? 'right' : 'left'};padding:8px;border-top:2px solid ${C.ink};font-weight:700;font-size:13px;${r ? 'white-space:nowrap' : ''}">${s}</td>`).join('')}</tr>` : ''}</table>`;
  const vacio = (s) => `<p style="margin:4px 0 8px;color:${C.mut};font-size:13px">${s}</p>`;
  let sec = 0;
  const seccion = (titulo, cuerpo, nota) => `<tr><td style="padding:22px 28px 4px">
    <div style="font-size:11px;color:${C.wine};font-weight:700;letter-spacing:.08em">${String(++sec).padStart(2, '0')}</div>
    <h2 style="margin:2px 0 8px;font-size:17px;color:${C.ink}">${titulo}</h2>${nota ? `<p style="margin:0 0 6px;color:${C.mut};font-size:12px">${nota}</p>` : ''}${cuerpo}</td></tr>`;
  const kpi = (l, v, color) => `<td style="padding:6px;width:33%"><div style="background:${C.bg};border-radius:10px;padding:12px">
    <div style="font-size:11px;color:${C.mut};font-weight:600">${l}</div><div style="font-size:19px;font-weight:700;color:${color || C.ink};margin-top:2px">${v}</div></div></td>`;

  const kpis = [
    ['Ventas netas', plata(ventasNetas)], ['Costo de mercadería', plata(costoTotal)], ['Ganancia bruta', plata(ganancia), ganancia >= 0 ? C.ok : C.bad],
    ['Mesas', String(mesas)], ['Cubiertos', String(cubiertos)], ['Ticket promedio', plata(mesas ? ventasNetas / mesas : 0)],
    ['Promedio por cubierto', plata(cubiertos ? ventasNetas / cubiertos : 0)], ['Descuentos', plata(descuentos)], ...(facturas.length ? [['Facturado ARCA', `${facturas.filter((f) => f.estado === 'emitida').length} · ${plata(facturado)}`]] : []), ...(notasCredito.length ? [['Notas de crédito', `${notasCredito.length} · ${plata(ncTotal)}`, C.bad]] : []), ['Negativos', `${negativos.length} · ${plata(negTotal)}`, negativos.length ? C.bad : C.ink],
  ];
  const filasKpi = [];
  for (let i = 0; i < kpis.length; i += 3) filasKpi.push(`<tr>${kpis.slice(i, i + 3).map((k) => kpi(...k)).join('')}</tr>`);

  const alerta = Math.abs(dif) >= 1 ? `<tr><td style="padding:16px 28px 0"><div style="background:${dif < 0 ? C.badL : C.okL};border-radius:10px;padding:12px 14px;font-size:14px;color:${dif < 0 ? C.bad : C.ok};font-weight:600">
    ${dif < 0 ? 'Faltante' : 'Sobrante'} de caja: ${plata(Math.abs(dif))} (contado ${plata(contado)} · debería haber ${plata(esperado)})</div></td></tr>` : '';
  const alertaNeg = negativos.length ? `<tr><td style="padding:10px 28px 0"><div style="background:${C.badL};border-radius:10px;padding:12px 14px;font-size:14px;color:${C.bad};font-weight:600">
    ${negativos.length === 1 ? 'Hubo 1 negativo' : `Hubo ${negativos.length} negativos`} por ${plata(negTotal)}. Detalle en la sección "Negativos".</div></td></tr>` : '';

  const cuerpo = [];
  cuerpo.push(seccion('Resumen del turno', `<table role="presentation" cellspacing="0" cellpadding="0" style="width:100%;border-collapse:collapse">${filasKpi.join('')}</table>`));
  cuerpo.push(seccion('Ventas por medio de pago', mediosArr.length ? tabla([['Medio'], ['Cobros', 1], ['Monto', 1], ['Comisión', 1], ['Neto', 1]],
    mediosArr.map((m) => `<tr>${td(esc(m.medio))}${td(m.n, 1)}${td(plata(m.monto), 1)}${td(m.com ? plata(-m.com) : '—', 1, m.com ? `color:${C.bad}` : '')}${td(plata(m.monto - m.com), 1)}</tr>`),
    [['Total'], [mediosArr.reduce((a, m) => a + m.n, 0), 1], [plata(cobrado), 1], [plata(-comisionTotal), 1], [plata(cobrado - comisionTotal), 1]]) : vacio('No hubo cobros.')));
  if (cupones.length) cuerpo.push(seccion('Cupones de tarjeta y QR', tabla([['Hora'], ['Mesa'], ['Medio'], ['Cupón'], ['Monto', 1]],
    cupones.map((p) => `<tr>${td(hora(p.created_at))}${td(esc(p.mesa || ''))}${td(esc(p.medio))}${td(esc(p.cupon))}${td(plata(n(p.monto)), 1)}</tr>`))));
  const mozosArr = [...porMozo.values()].sort((a, b) => b.ventas - a.ventas);
  cuerpo.push(seccion('Ventas por mozo', mozosArr.length ? tabla([['Mozo'], ['Mesas', 1], ['Cubiertos', 1], ['Ventas', 1], ['Ticket promedio', 1], ['Descuentos', 1]],
    mozosArr.map((m) => `<tr>${td(esc(m.mozo))}${td(m.mesas, 1)}${td(m.cub, 1)}${td(plata(m.ventas), 1)}${td(plata(m.mesas ? m.ventas / m.mesas : 0), 1)}${td(m.desc ? plata(m.desc) : '—', 1)}</tr>`)) : vacio('No hubo mesas cobradas.')));
  cuerpo.push(seccion('Negativos (anulaciones)', negativos.length ? tabla([['Hora'], ['Mesa'], ['Producto'], ['Cant.', 1], ['Importe', 1], ['Motivo'], ['Anuló']],
    negativos.map((x) => `<tr>${td(hora(x.hora))}${td(esc(x.mesa))}${td(esc(x.producto))}${td(x.cant, 1)}${td(plata(x.importe), 1, `color:${C.bad}`)}${td(esc(x.motivo))}${td(esc(x.por))}</tr>`),
    [['Total'], [''], [''], [negativos.reduce((a, x) => a + x.cant, 0), 1], [plata(negTotal), 1], [''], ['']]) : vacio('No hubo negativos en este turno.'),
    'Productos ya enviados a barra o cocina que el encargado sacó de una mesa. No vuelven al stock.'));
  cuerpo.push(seccion('Rentabilidad de vinos por botella', vinosArr.length ? tabla([['Vino'], ['Bot.', 1], ['Cobrado', 1], ['Costo', 1], ['Comisión', 1], ['Ganancia', 1], ['Margen', 1]],
    vinosArr.map((v) => { const g = v.neto - v.costo - v.com; return `<tr>${td(esc(v.nombre))}${td(v.cant, 1)}${td(plata(v.neto), 1)}${td(plata(v.costo), 1)}${td(plata(v.com), 1)}${td(plata(g), 1, `font-weight:600;color:${g >= 0 ? C.ok : C.bad}`)}${td(pct(v.neto ? g / v.neto * 100 : 0), 1)}</tr>`; }),
    (() => { const s = vinosArr.reduce((a, v) => ({ c: a.c + v.cant, n: a.n + v.neto, k: a.k + v.costo, m: a.m + v.com }), { c: 0, n: 0, k: 0, m: 0 }); const g = s.n - s.k - s.m; return [['Total'], [s.c, 1], [plata(s.n), 1], [plata(s.k), 1], [plata(s.m), 1], [plata(g), 1], [pct(s.n ? g / s.n * 100 : 0), 1]]; })())
    : vacio('No se vendieron botellas.'), 'Cobrado = precio de carta menos los descuentos de la mesa. La comisión de tarjeta se reparte según lo que pesó cada vino en la cuenta.'));
  const copasRinden = abiertasArr.reduce((a, v) => a + v.cant, 0) * 5;
  cuerpo.push(seccion('Vino por copa', (abiertasArr.length ? tabla([['Botella abierta para copas'], ['Bot.', 1], ['Costo', 1]],
    abiertasArr.map((v) => `<tr>${td(esc(v.nombre))}${td(v.cant, 1)}${td(plata(v.costo), 1)}</tr>`),
    [['Total'], [abiertasArr.reduce((a, v) => a + v.cant, 0), 1], [plata(costoCopas), 1]]) : vacio('No se abrieron botellas para copas.')) +
    `<table role="presentation" cellspacing="0" cellpadding="0" style="width:100%;border-collapse:collapse;margin-top:6px"><tr>
      ${kpi('Copas vendidas', String(copas.cant))}${kpi('Copas que rinden las botellas abiertas', String(copasRinden))}${kpi('Ganancia de copas', plata(copas.ingreso - costoCopas - (copas.com || 0)), copas.ingreso - costoCopas >= 0 ? C.ok : C.bad)}</tr></table>
    <p style="margin:6px 0 0;font-size:12px;color:${C.mut}">Cobrado en copas ${plata(copas.ingreso)}. Cada botella rinde 5 copas.${copasRinden && copas.cant < copasRinden ? ` Quedan ${copasRinden - copas.cant} copas sin vender de lo abierto en este turno.` : ''}</p>`));
  cuerpo.push(seccion('Resto del consumo', restoArr.length ? tabla([['Categoría'], ['Unid.', 1], ['Cobrado', 1], ['Costo', 1], ['Ganancia', 1]],
    restoArr.map((r) => `<tr>${td(`<b>${esc(r.categoria)}</b><br><span style="color:${C.mut};font-size:12px">${[...r.productos].map(([p, q]) => `${q} × ${esc(p)}`).join(', ')}</span>`)}${td(r.cant, 1)}${td(plata(r.neto), 1)}${td(r.costo ? plata(r.costo) : 'sin cargar', 1, r.costo ? '' : `color:${C.mut}`)}${td(plata(r.neto - r.costo - r.com), 1)}</tr>`),
    [['Total'], [restoArr.reduce((a, r) => a + r.cant, 0), 1], [plata(restoArr.reduce((a, r) => a + r.neto, 0)), 1], [plata(costoResto), 1], [plata(restoArr.reduce((a, r) => a + r.neto - r.costo - r.com, 0)), 1]]) : vacio('Sin consumo de cocina ni barra.')));
  cuerpo.push(seccion('Consumo de socios y empleados', internos.length ? tabla([['Hora'], ['Quién'], ['Consumo'], ['A carta', 1], ['Costo', 1]],
    internos.map((x) => `<tr>${td(hora(x.hora))}${td(`${esc(x.persona)}<br><span style="color:${C.mut};font-size:12px">${esc(x.tipo)}</span>`)}${td(esc(x.detalle))}${td(plata(x.carta), 1)}${td(plata(x.costo), 1)}</tr>`),
    [['Total'], [''], [''], [plata(internos.reduce((a, x) => a + x.carta, 0)), 1], [plata(internos.reduce((a, x) => a + x.costo, 0)), 1]]) : vacio('No hubo consumo interno.'),
    'No suma a las ventas ni entra a la caja. Se descontó del stock.'));
  cuerpo.push(seccion('Descuentos', descMesas.length ? tabla([['Hora'], ['Mesa'], ['Vinos', 1], ['Platos', 1], ['Total', 1], ['Monto', 1], ['Cobró']],
    descMesas.map((x) => `<tr>${td(hora(x.hora))}${td(esc(x.mesa))}${td(x.vinos ? x.vinos + '%' : '—', 1)}${td(x.platos ? x.platos + '%' : '—', 1)}${td(x.total ? x.total + '%' : '—', 1)}${td(plata(x.monto), 1)}${td(esc(x.por))}</tr>`),
    [['Total'], [''], [plata(desc.vinos), 1], [plata(desc.platos), 1], [plata(desc.total), 1], [plata(descuentos), 1], ['']]) : vacio('No hubo descuentos.')));
  if (facturas.length) {
    const nro = (f) => f.numero ? `${f.letra} ${String(f.pto_vta).padStart(5, '0')}-${String(f.numero).padStart(8, '0')}` : `${f.letra} (pendiente)`;
    cuerpo.push(seccion('Mesas facturadas', tabla([['Hora'], ['Mesa'], ['Comprobante'], ['Cliente'], ['Total', 1]],
      facturas.map((f) => `<tr>${td(hora(f.emitida_at || f.created_at))}${td(esc(f.mesa))}${td(esc(nro(f)) + (f.ambiente !== 'produccion' ? ` <span style="color:${C.mut};font-size:12px">(prueba)</span>` : ''))}${td(esc(f.receptor || 'Consumidor final'))}${td(plata(f.total), 1)}</tr>`),
      [['Total facturado'], [''], [''], [''], [plata(facturado), 1]]), 'Facturas electrónicas emitidas con ARCA en este turno. Las pendientes se mandan solas cuando vuelve la conexión.'));
  }
  if (notasCredito.length) cuerpo.push(seccion('Notas de crédito', notasCredito.length ? tabla([['Hora'], ['Mesa'], ['Motivo'], ['Hizo'], ['Monto', 1]],
    notasCredito.map((x) => `<tr>${td(hora(x.hora))}${td(esc(x.mesa))}${td(esc(x.motivo || '—'))}${td(esc(x.por || '—'))}${td(plata(x.monto), 1, `font-weight:600;color:${C.bad}`)}</tr>`),
    [['Total'], [''], [''], [''], [plata(ncTotal), 1]]) : vacio('No hubo notas de crédito.'), 'Las hace solo el encargado en la PC principal, siempre con el motivo. Ya están restadas de las ventas.'));
  cuerpo.push(seccion('Movimientos de caja', movsArr.length ? tabla([['Hora'], ['Operación'], ['Detalle'], ['Medio'], ['Usuario'], ['Monto', 1]],
    movsArr.map((m) => `<tr>${td(hora(m.created_at))}${td(esc(m.op.nombre))}${td(esc([m.destinatario && 'Para: ' + m.destinatario, m.detalle].filter(Boolean).join(' · ') || '—'))}${td(esc(m.medio))}${td(esc(m.usuario))}${td(plata(m.op.signo * n(m.monto)), 1, `font-weight:600;color:${m.op.signo > 0 ? C.ok : C.bad}`)}</tr>`)) : vacio('No hubo operaciones de caja.')));
  const filasB = Object.entries(billetes).filter(([k]) => k !== 'monedas').sort((a, b) => Number(b[0]) - Number(a[0]))
    .map(([d, q]) => `<tr>${td(plata(Number(d)))}${td(q, 1)}${td(plata(Number(d) * q), 1)}</tr>`);
  if (n(billetes.monedas)) filasB.push(`<tr>${td('Monedas y otros')}${td('', 1)}${td(plata(billetes.monedas), 1)}</tr>`);
  const efMovs = movsArr.filter((m) => m.medio === 'Efectivo').reduce((a, m) => a + m.op.signo * n(m.monto), 0);
  cuerpo.push(seccion('Arqueo de caja', `<table role="presentation" cellspacing="0" cellpadding="0" style="width:100%;border-collapse:collapse">
      <tr>${td('Cambio inicial')}${td(plata(cambioInicial), 1)}</tr><tr>${td('Ventas en efectivo')}${td(plata(efectivoVentas), 1)}</tr>
      <tr>${td('Operaciones en efectivo')}${td(plata(efMovs), 1)}</tr><tr>${td('<b>Debería haber</b>')}${td(`<b>${plata(esperado)}</b>`, 1)}</tr>
      <tr>${td('<b>Contó el cajero</b>')}${td(`<b>${plata(contado)}</b>`, 1)}</tr>
      <tr>${td('<b>Diferencia</b>')}${td(`<b>${plata(dif)}</b>`, 1, `color:${Math.abs(dif) < 1 ? C.ok : dif < 0 ? C.bad : C.ok}`)}</tr>
      <tr>${td('Cambio que queda para el próximo turno')}${td(plata(t.cambio_deja), 1)}</tr><tr>${td('Efectivo para retirar')}${td(plata(contado - n(t.cambio_deja)), 1)}</tr></table>` +
    (filasB.length ? `<div style="margin-top:10px">${tabla([['Billete'], ['Cantidad', 1], ['Subtotal', 1]], filasB, [['Total contado'], ['', 1], [plata(contado), 1]])}</div>` : '')));
  if (pasanArr.length) cuerpo.push(seccion('Mesas que pasan al turno siguiente', tabla([['Mesa'], ['Total', 1]],
    pasanArr.map((x) => `<tr>${td(esc(x.mesa))}${td(plata(x.total), 1)}</tr>`), [['Total'], [plata(pasanArr.reduce((a, x) => a + x.total, 0)), 1]])));

  const asunto = `Cierre ${t.local} · ${t.franja} · ${new Date(t.cerrado_at || Date.now()).toLocaleDateString('es-AR', { timeZone: TZ })} · ${plata(ventasNetas)}${negativos.length ? ` · ${negativos.length} negativo${negativos.length > 1 ? 's' : ''}` : ''}${Math.abs(dif) >= 1 ? ` · ${dif < 0 ? 'faltante' : 'sobrante'} ${plata(Math.abs(dif))}` : ''}`;
  const html = `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${esc(asunto)}</title></head>
<body style="margin:0;background:${C.bg};font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:${C.ink}">
<table role="presentation" cellspacing="0" cellpadding="0" style="width:100%;background:${C.bg}"><tr><td style="padding:20px 10px">
<table role="presentation" cellspacing="0" cellpadding="0" style="width:100%;max-width:720px;margin:0 auto;background:#fff;border-radius:14px;overflow:hidden">
<tr><td style="background:${C.ink};color:#F6F3EE;padding:22px 28px">
  <div style="font-size:26px;font-weight:700;letter-spacing:-.02em">vinito</div>
  <div style="font-size:15px;margin-top:4px">Cierre de turno #${t.numero} · ${esc(t.local)} · ${esc(t.franja)}</div>
  <div style="font-size:12px;color:#CFC6BC;margin-top:4px">${fecha(t.abierto_at)} · de ${hora(t.abierto_at)} a ${hora(t.cerrado_at)} · abrió ${esc(t.abierto_por)}, cerró ${esc(t.cerrado_por || '—')}</div>
</td></tr>${alerta}${alertaNeg}${cuerpo.join('')}
<tr><td style="padding:18px 28px 24px;font-size:11px;color:${C.mut}">Reporte automático de la caja de Vinito. Solo para los socios: el cajero no lo ve.</td></tr>
</table></td></tr></table></body></html>`;
  return { asunto, html, datos };
}

// Railway (plan Hobby) bloquea el SMTP: se usa un servicio de mail por HTTPS.
//   BREVO_API_KEY  → Brevo (remitente: un mail verificado en Brevo, MAIL_FROM)
//   RESEND_API_KEY → Resend (remitente: MAIL_FROM de un dominio verificado, o onboarding@resend.dev para probar)
//   SMTP_USER + SMTP_PASS → SMTP (solo funciona en el plan Pro de Railway)
const mailConfigurado = () => !!(process.env.BREVO_API_KEY || process.env.RESEND_API_KEY || (process.env.SMTP_USER && process.env.SMTP_PASS));
async function postJson(url, headers, body) {
  const ctl = new AbortController(); const tm = setTimeout(() => ctl.abort(), 20000);
  try {
    const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body), signal: ctl.signal });
    const txt = await r.text();
    if (!r.ok) throw new Error(`el servicio de mail respondió ${r.status}: ${txt.slice(0, 200)}`);
  } catch (e) { throw new Error(e.name === 'AbortError' ? 'el servicio de mail no respondió' : e.message); } finally { clearTimeout(tm); }
}
async function enviarMail({ para, asunto, html }) {
  if (!para || !para.length) throw new Error('No hay mails cargados para el reporte de cierre');
  const from = process.env.MAIL_FROM || process.env.SMTP_USER || '';
  if (process.env.BREVO_API_KEY) {
    if (!from) throw new Error('Falta MAIL_FROM: el mail remitente verificado en Brevo');
    return postJson('https://api.brevo.com/v3/smtp/email', { 'api-key': process.env.BREVO_API_KEY },
      { sender: { name: 'Vinito Caja', email: from }, to: para.map((email) => ({ email })), subject: asunto, htmlContent: html });
  }
  if (process.env.RESEND_API_KEY) {
    return postJson('https://api.resend.com/emails', { Authorization: 'Bearer ' + process.env.RESEND_API_KEY },
      { from: `Vinito Caja <${process.env.MAIL_FROM || 'onboarding@resend.dev'}>`, to: para, subject: asunto, html });
  }
  const user = process.env.SMTP_USER, pass = process.env.SMTP_PASS;
  if (!user || !pass) throw new Error('Falta configurar el envío de mails (BREVO_API_KEY o RESEND_API_KEY en Railway)');
  const nodemailer = require('nodemailer');
  const port = Number(process.env.SMTP_PORT || 465);
  const tr = nodemailer.createTransport({ host: process.env.SMTP_HOST || 'smtp.gmail.com', port, secure: port === 465, auth: { user, pass },
    connectionTimeout: 15000, greetingTimeout: 15000, socketTimeout: 20000 });
  await tr.sendMail({ from: `"Vinito Caja" <${user}>`, to: para.join(', '), subject: asunto, html });
}

module.exports = { armarReporte, enviarMail, mailConfigurado };
