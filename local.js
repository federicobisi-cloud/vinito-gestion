// =====================================================================
// Caja Vinito · servidor del local
// Corre en la PC principal del local. La PC de mozos entra por la red del local
// (http://NOMBRE-DE-LA-PC:3000/caja) y la comandera la atiende el agente de impresión
// (http://localhost:3000). Sigue funcionando sin internet; cuando vuelve la conexión
// sube todo a la nube y baja la carta, los usuarios y el stock (caja-sync.js).
//
// Variables (archivo .env de esta carpeta, lo arma el instalador):
//   CAJA_MODO_LOCAL   Wheelwright | Pichincha
//   DATABASE_URL      base de esta PC
//   CAJA_NUBE         https://vinito-gestion-production.up.railway.app
//   CAJA_SYNC_TOKEN   el mismo valor que en Railway
//   CAJA_PRINT_TOKEN  token del agente de impresión de esta PC
//   SESSION_SECRET    secreto de las sesiones de esta PC
//   PORT              3000
// =====================================================================
require('dotenv').config({ path: require('path').join(__dirname, '.env') });
const express = require('express');
const session = require('express-session');
const path = require('path');
const { Pool } = require('pg');
const sync = require('./caja-sync');

const LOCAL = process.env.CAJA_MODO_LOCAL;
if (!sync.OFFSET[LOCAL]) { console.error('Falta CAJA_MODO_LOCAL (Wheelwright o Pichincha) en .env'); process.exit(1); }
if (!process.env.CAJA_NUBE || !process.env.CAJA_SYNC_TOKEN) { console.error('Faltan CAJA_NUBE o CAJA_SYNC_TOKEN en .env'); process.exit(1); }

const PORT = Number(process.env.PORT) || 3000;
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 10 });

// helpers que usa la caja (los mismos que en server.js)
function num(v) { const n = Number(v); return Number.isFinite(n) ? n : 0; }
function norm(s) { return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/\s+/g, ' ').trim(); }
function claveVino(e, c, b) { return [norm(e), norm(c), norm(b)].join('|'); }
function plata(v) { const s = String(v || '').replace(/[^0-9,.-]/g, ''); return s ? num(s.replace(/\./g, '').replace(',', '.')) : 0; }
const soloNube = () => { throw new Error('Esto se hace desde la nube'); };

async function arrancar() {
  // espera a la base (en el arranque de Windows puede tardar unos segundos)
  for (let i = 0; ; i++) {
    try { await pool.query('SELECT 1'); break; } catch (e) {
      if (i > 60) throw e;
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  await sync.esquemaLocal(pool, LOCAL);

  const app = express();
  app.use(express.json({ limit: '2mb' }));
  app.use(session({
    store: new (require('connect-pg-simple')(session))({ pool, tableName: 'sesiones', createTableIfMissing: true }),
    secret: process.env.SESSION_SECRET || 'caja-local-' + LOCAL,
    resave: false,
    saveUninitialized: false,
    // la PC de mozos queda logueada todo el servicio (en la red del local, sin HTTPS)
    cookie: { maxAge: 1000 * 60 * 60 * 16, sameSite: 'lax', secure: false },
  }));

  let sincro = null;
  const caja = require('./caja')(app, pool, {
    num, norm, claveVino, plata, syncEstado: () => (sincro ? sincro.estado() : null),
    vincularLocal: soloNube, leerHoja: soloNube, columnasCatalogo: soloNube, sheetsClient: soloNube,
    serviceAccountEmail: () => null, leerTraslados: soloNube, resolvedorVinos: soloNube, marcarSkuUnicos: soloNube,
  });
  await caja.listo;
  await sync.disparadoresLocal(pool, LOCAL);
  sincro = sync.iniciarLocal(pool, { local: LOCAL, nube: process.env.CAJA_NUBE, token: process.env.CAJA_SYNC_TOKEN });

  app.get('/', (req, res) => res.redirect('/caja'));
  app.get('/estado-sync', (req, res) => res.json({ local: LOCAL, ...sincro.estado() }));
  app.use(express.static(path.join(__dirname, 'public')));

  app.listen(PORT, '0.0.0.0', () => console.log(`Caja Vinito ${LOCAL} · servidor del local en el puerto ${PORT}`));
}

arrancar().catch((err) => { console.error('No arrancó el servidor del local:', err); process.exit(1); });
