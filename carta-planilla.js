// Lee las hojas Tragos, Platos y Mediodia de la planilla de costos y arma la lista de productos para la caja.
// Tragos es una tabla (A categoría, B nombre, C descripción, D precio, F-G cantidad y medida).
// Platos y Mediodia están armadas como la carta impresa, en bloques de columnas: un producto es un texto
// con el precio en la celda de la derecha; la categoría es el título del bloque y la descripción, la fila de abajo.

const precioDe = (v) => {
  const s = String(v == null ? '' : v).trim();
  if (!/^\$?\s*[\d.,]+$/.test(s)) return null;
  const n = Number(s.replace(/[$\s.]/g, '').replace(',', '.'));
  return n >= 100 ? Math.round(n) : null; // descarta números chicos (cantidades, márgenes)
};
const limpiar = (s) => String(s == null ? '' : s).replace(/\s*\(logo[^)]*\)/gi, '').replace(/\s+/g, ' ').trim();
// nombre para la caja: sin aclaraciones de porción ("Picada Vinito TM / Comen 2 . Pican 3" → "Picada Vinito TM")
const nombreCaja = (s) => limpiar(s).replace(/\s*\/\s*comen\b.*$/i, '').trim();
const letras = (s) => String(s).replace(/[^A-Za-zÁÉÍÓÚÑáéíóúñ]/g, '');
const esMayus = (s) => { const l = letras(s); return l.length >= 3 && l === l.toUpperCase(); };
const capital = (s) => { const t = limpiar(s).split(/\s+-\s+/)[0].trim().toLowerCase(); return t.charAt(0).toUpperCase() + t.slice(1); };

function deTabla(filas, destino) {
  const out = [];
  let cat = '';
  filas.slice(1).forEach((f) => {
    if (f[0] && String(f[0]).trim()) cat = capital(f[0]);
    const nombre = nombreCaja(f[1]), precio = precioDe(f[3]);
    if (!nombre || precio == null) return;
    const medida = f[5] && f[6] ? `${f[5]} ${f[6]}` : '';
    out.push({ categoria: cat || 'Tragos', nombre, detalle: limpiar([f[2], medida].filter(Boolean).join(' · ')), precio, destino });
  });
  return out;
}

function deCarta(filas, destino, prefijo) {
  const cel = (r, c) => limpiar((filas[r] || [])[c]);
  const out = [], usadas = new Set();
  const ancho = Math.max(0, ...filas.map((f) => f.length));
  const esValor = (r, c) => /valor carta/i.test(cel(r, c));
  const esTitulo = (r, c) => {
    const t = cel(r, c);
    if (!t || precioDe((filas[r] || [])[c + 1]) != null) return false;
    return esMayus(t) || [c, c + 1, c + 2].some((k) => esValor(r + 1, k));
  };
  const esProducto = (r, c) => cel(r, c) && precioDe(cel(r, c)) == null && precioDe((filas[r] || [])[c + 1]) != null;
  for (let c = 0; c < ancho; c++) {
    let cat = '';
    for (let r = 0; r < filas.length; r++) {
      const t = cel(r, c);
      if (!t || /valor carta/i.test(t)) continue;
      if (usadas.has(r + ':' + c)) continue; // ya leída como ingrediente o descripción de otro producto
      if (esTitulo(r, c)) { cat = capital(t); continue; }
      // precio escrito dentro del texto: "Opción crema / dulce de leche - $2.000"
      const enTexto = t.match(/^(.*?)\s*-\s*\$\s*([\d.]+)\s*$/);
      if (enTexto && !usadas.has(r + ':' + c)) {
        out.push({ categoria: cat, nombre: enTexto[1].trim(), detalle: '', precio: precioDe(enTexto[2]), destino });
        continue;
      }
      if (!esProducto(r, c)) continue;
      let nombre = t, detalle = '';
      const arriba = cel(r - 1, c);
      // nombre en la fila de arriba sin precio (ej. "Hummus de la casa" / descripción con el precio al lado)
      if (arriba && !esTitulo(r - 1, c) && !esProducto(r - 1, c) && !usadas.has((r - 1) + ':' + c) && precioDe(arriba) == null && r > 0 && !(filas[r - 2] || [])[c]) {
        nombre = arriba; detalle = t;
      } else {
        const abajo = cel(r + 1, c);
        if (abajo && !esProducto(r + 1, c) && !esTitulo(r + 1, c) && !/-\s*\$\s*[\d.]+\s*$/.test(abajo)) { detalle = abajo; usadas.add((r + 1) + ':' + c); }
      }
      // ingredientes listados dos columnas a la derecha
      const ing = [];
      for (let k = r; k < filas.length && cel(k, c + 2) && precioDe(cel(k, c + 2)) == null; k++) {
        if (k > r && esProducto(k, c)) break;
        ing.push(cel(k, c + 2));
        usadas.add(k + ':' + (c + 2));
      }
      if (ing.length > 1 && !detalle) detalle = ing.join(', ');
      else if (ing.length > 1) detalle += ' · ' + ing.join(', ');
      out.push({ categoria: cat, nombre: nombreCaja(nombre), detalle, precio: precioDe(cel(r, c + 1)), destino });
      usadas.add(r + ':' + c);
    }
  }
  return out.map((p) => ({ ...p, categoria: (prefijo ? prefijo + ' · ' : '') + (p.categoria || 'Varios') }));
}

module.exports = { deTabla, deCarta, precioDe };
