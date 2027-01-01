// =====================================================================
// ---------- CAJA: factura electrónica con ARCA (WSAA + WSFEv1) ----------
//  · Cada local tiene su propio certificado (su clave privada se genera en el sistema y no sale de él):
//    así el servidor de cada local pide su propia autorización a ARCA sin pisarse con el otro.
//  · La clave, el pedido (.csr) y el certificado (.crt) viven en caja_arca_cred (nunca en caja_config,
//    que se muestra en pantalla). El local baja solo la fila de su local.
//  · La autorización de ARCA (token y sign, dura 12 h) queda en caja_arca_ta: ARCA no deja pedir otra
//    mientras la anterior siga vigente, así que se reutiliza.
//  · Las facturas se numeran con el último comprobante que informa ARCA para ese punto de venta.
//    Si se corta internet a mitad de camino, antes de reintentar se consulta si ARCA ya la autorizó.
// Sin dependencias: el CSR y la firma CMS se arman a mano (DER) con el crypto de Node.
// =====================================================================
const crypto = require('crypto');
const https = require('https');

const URLS = {
  homologacion: { wsaa: 'https://wsaahomo.afip.gov.ar/ws/services/LoginCms', wsfe: 'https://wswhomo.afip.gov.ar/wsfev1/service.asmx' },
  produccion: { wsaa: 'https://wsaa.afip.gov.ar/ws/services/LoginCms', wsfe: 'https://servicios1.afip.gov.ar/wsfev1/service.asmx' },
};
// para pruebas locales contra un ARCA simulado
const urlDe = (amb, cual) => process.env['ARCA_URL_' + cual.toUpperCase()] || URLS[amb][cual];

// tipos de comprobante y condiciones frente al IVA (tablas de ARCA)
const CBTE = { A: 1, B: 6 };
const COND_IVA = { ri: { id: 1, nombre: 'IVA Responsable Inscripto' }, mono: { id: 6, nombre: 'Responsable Monotributo' }, exento: { id: 4, nombre: 'IVA Sujeto Exento' }, cf: { id: 5, nombre: 'Consumidor Final' } };
const ALIC_21 = 5; // id de alícuota 21 %

// ---------- DER mínimo ----------
function largo(n) {
  if (n < 0x80) return Buffer.from([n]);
  const b = []; while (n > 0) { b.unshift(n & 0xff); n >>= 8; }
  return Buffer.from([0x80 | b.length, ...b]);
}
const tlv = (tag, ...partes) => { const v = Buffer.concat(partes.map((p) => (Buffer.isBuffer(p) ? p : Buffer.from(p)))); return Buffer.concat([Buffer.from([tag]), largo(v.length), v]); };
const seq = (...p) => tlv(0x30, ...p);
const set = (...p) => tlv(0x31, ...p);
const setOrdenado = (items) => tlv(0x31, ...items.slice().sort(Buffer.compare)); // DER: SET OF ordenado
const int = (n) => { let h = n.toString(16); if (h.length % 2) h = '0' + h; let b = Buffer.from(h, 'hex'); if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0]), b]); return tlv(0x02, b); };
const nulo = () => Buffer.from([0x05, 0x00]);
const octetos = (b) => tlv(0x04, b);
const bits = (b) => tlv(0x03, Buffer.from([0]), b);
const ctx = (n, ...p) => tlv(0xa0 + n, ...p);
function oid(s) {
  const p = s.split('.').map(Number), out = [p[0] * 40 + p[1]];
  for (const n of p.slice(2)) { const b = [n & 0x7f]; let x = n >> 7; while (x > 0) { b.unshift(0x80 | (x & 0x7f)); x >>= 7; } out.push(...b); }
  return tlv(0x06, Buffer.from(out));
}
const utf8 = (s) => tlv(0x0c, Buffer.from(String(s), 'utf8'));
const imprimible = (s) => tlv(0x13, Buffer.from(String(s), 'ascii'));
function utcTime(d) { const p = (n) => String(n).padStart(2, '0'); return tlv(0x17, Buffer.from(`${p(d.getUTCFullYear() % 100)}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`, 'ascii')); }
// lee un elemento DER en la posición i: { tag, ini (contenido), fin, total (con cabecera) }
function leer(buf, i) {
  const tag = buf[i]; let l = buf[i + 1], h = 2;
  if (l & 0x80) { const n = l & 0x7f; l = 0; for (let k = 0; k < n; k++) l = l * 256 + buf[i + 2 + k]; h += n; }
  return { tag, desde: i, ini: i + h, fin: i + h + l };
}
const hijos = (buf, el) => { const out = []; let i = el.ini; while (i < el.fin) { const e = leer(buf, i); out.push(e); i = e.fin; } return out; };

const OID = {
  rsa: '1.2.840.113549.1.1.1', sha256rsa: '1.2.840.113549.1.1.11', sha256: '2.16.840.1.101.3.4.2.1',
  data: '1.2.840.113549.1.7.1', signedData: '1.2.840.113549.1.7.2',
  contentType: '1.2.840.113549.1.9.3', messageDigest: '1.2.840.113549.1.9.4', signingTime: '1.2.840.113549.1.9.5',
  C: '2.5.4.6', O: '2.5.4.10', CN: '2.5.4.3', serialNumber: '2.5.4.5',
};

// ---------- clave y pedido de certificado ----------
function generarClave() {
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  return privateKey.export({ type: 'pkcs8', format: 'pem' });
}
// CSR PKCS#10 con los datos que pide ARCA: país, organización, alias (CN) y "CUIT nnnnnnnnnnn"
function generarCSR(keyPem, { cuit, organizacion, alias }) {
  const key = crypto.createPrivateKey(keyPem);
  const spki = crypto.createPublicKey(key).export({ type: 'spki', format: 'der' });
  const rdn = (o, v) => set(seq(oid(o), v));
  const nombre = seq(rdn(OID.C, imprimible('AR')), rdn(OID.O, utf8(organizacion)), rdn(OID.CN, utf8(alias)), rdn(OID.serialNumber, imprimible('CUIT ' + cuit)));
  const info = seq(int(0), nombre, spki, ctx(0));
  const firma = crypto.sign('sha256', info, key);
  const der = seq(info, seq(oid(OID.sha256rsa), nulo()), bits(firma));
  return '-----BEGIN CERTIFICATE REQUEST-----\n' + der.toString('base64').replace(/(.{64})/g, '$1\n').trim() + '\n-----END CERTIFICATE REQUEST-----\n';
}
// datos del certificado que devolvió ARCA (y que sea de esta clave)
function leerCertificado(certPem, keyPem) {
  const limpio = String(certPem || '').trim();
  if (!/-----BEGIN CERTIFICATE-----/.test(limpio)) throw new Error('No parece un certificado: tiene que empezar con -----BEGIN CERTIFICATE-----');
  let x;
  try { x = new crypto.X509Certificate(limpio); } catch { throw new Error('El certificado está incompleto o dañado'); }
  if (keyPem && !x.checkPrivateKey(crypto.createPrivateKey(keyPem))) throw new Error('Este certificado no corresponde al pedido generado para este local');
  return { pem: limpio + '\n', desde: new Date(x.validFrom).toISOString(), hasta: new Date(x.validTo).toISOString(), sujeto: x.subject.replace(/\n/g, ', '), emisor: x.issuer.replace(/\n/g, ', ') };
}

// ---------- firma CMS del pedido de acceso (TRA) ----------
function firmarCMS(contenido, certPem, keyPem) {
  const certDer = Buffer.from(certPem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, ''), 'base64');
  const cert = leer(certDer, 0), tbs = hijos(certDer, cert)[0], campos = hijos(certDer, tbs);
  const k = campos[0].tag === 0xa0 ? 1 : 0; // el [0] de versión es opcional
  const serial = certDer.subarray(campos[k].desde, campos[k].fin), emisor = certDer.subarray(campos[k + 2].desde, campos[k + 2].fin);
  const algSha = seq(oid(OID.sha256), nulo());
  const atributos = [
    seq(oid(OID.contentType), set(oid(OID.data))),
    seq(oid(OID.signingTime), set(utcTime(new Date()))),
    seq(oid(OID.messageDigest), set(octetos(crypto.createHash('sha256').update(contenido).digest()))),
  ];
  const firmados = setOrdenado(atributos);
  const firma = crypto.sign('sha256', firmados, crypto.createPrivateKey(keyPem));
  const signer = seq(int(1), seq(emisor, serial), algSha, Buffer.concat([Buffer.from([0xa0]), firmados.subarray(1)]), seq(oid(OID.rsa), nulo()), octetos(firma));
  const signed = seq(int(1), set(algSha), seq(oid(OID.data), ctx(0, octetos(contenido))), ctx(0, certDer), set(signer));
  return seq(oid(OID.signedData), ctx(0, signed)).toString('base64');
}

// ---------- SOAP ----------
// los servidores de ARCA usan claves DH cortas que Node rechaza por defecto: se baja el nivel de seguridad
// de los cifrados (el certificado del servidor se sigue verificando)
const agente = new https.Agent({ ciphers: 'DEFAULT@SECLEVEL=1', keepAlive: false });
function postSoap(url, accion, cuerpo, timeout = 25000) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const mod = u.protocol === 'http:' ? require('http') : https;
    const req = mod.request({ hostname: u.hostname, port: u.port || undefined, path: u.pathname + u.search, method: 'POST', agent: u.protocol === 'http:' ? undefined : agente,
      headers: { 'Content-Type': 'text/xml; charset=utf-8', SOAPAction: accion, 'Content-Length': Buffer.byteLength(cuerpo) } }, (res) => {
      let d = ''; res.setEncoding('utf8'); res.on('data', (c) => { d += c; }); res.on('end', () => resolve({ status: res.statusCode, body: d }));
    });
    req.setTimeout(timeout, () => req.destroy(Object.assign(new Error('ARCA no respondió a tiempo'), { red: true })));
    req.on('error', (e) => reject(Object.assign(e, { red: true })));
    req.end(cuerpo);
  });
}
const xmlEsc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const desesc = (s) => String(s).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
const tag = (xml, t) => { const m = new RegExp(`<(?:\\w+:)?${t}\\b[^>]*>([\\s\\S]*?)</(?:\\w+:)?${t}>`).exec(xml); return m ? m[1] : null; };
const todos = (xml, t) => [...xml.matchAll(new RegExp(`<(?:\\w+:)?${t}\\b[^>]*>([\\s\\S]*?)</(?:\\w+:)?${t}>`, 'g'))].map((m) => m[1]);

// hora de Argentina con su huso, como la pide ARCA
function isoAR(d) { const a = new Date(d.getTime() - 3 * 3600000); return a.toISOString().slice(0, 19) + '-03:00'; }
const fechaAR = (d = new Date()) => new Date(d.getTime() - 3 * 3600000).toISOString().slice(0, 10).replace(/-/g, '');

// pide el token y sign a WSAA. Si ARCA dice que ya hay uno vigente, avisa con ya_autenticado
async function loginWSAA(amb, certPem, keyPem) {
  const ahora = new Date();
  const tra = `<?xml version="1.0" encoding="UTF-8"?><loginTicketRequest version="1.0"><header><uniqueId>${Math.floor(ahora / 1000)}</uniqueId><generationTime>${isoAR(new Date(ahora - 600000))}</generationTime><expirationTime>${isoAR(new Date(+ahora + 600000))}</expirationTime></header><service>wsfe</service></loginTicketRequest>`;
  const cms = firmarCMS(Buffer.from(tra, 'utf8'), certPem, keyPem);
  const sobre = `<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:wsaa="http://wsaa.view.sua.dvadac.desein.afip.gov"><soapenv:Header/><soapenv:Body><wsaa:loginCms><wsaa:in0>${cms}</wsaa:in0></wsaa:loginCms></soapenv:Body></soapenv:Envelope>`;
  const r = await postSoap(urlDe(amb, 'wsaa'), '', sobre);
  const falla = tag(r.body, 'faultstring');
  if (falla || r.status >= 400) {
    const msg = desesc(falla || 'HTTP ' + r.status);
    const e = new Error(traducirWSAA(msg));
    if (/alreadyAuthenticated|ya posee un TA valido/i.test(msg)) e.ya_autenticado = true;
    throw e;
  }
  const ret = desesc(tag(r.body, 'loginCmsReturn') || '');
  const token = tag(ret, 'token'), sign = tag(ret, 'sign'), vence = tag(ret, 'expirationTime');
  if (!token || !sign) throw new Error('ARCA no devolvió la autorización');
  return { token, sign, vence: new Date(vence).toISOString() };
}
function traducirWSAA(m) {
  if (/alreadyAuthenticated|ya posee un TA valido/i.test(m)) return 'ARCA ya dio una autorización vigente a este certificado (dura hasta 12 horas)';
  if (/notAuthorized|no autorizado/i.test(m)) return 'El certificado no está asociado al servicio de factura electrónica (wsfe) en el Administrador de Relaciones';
  if (/cms\.cert\.expired|expired/i.test(m)) return 'El certificado venció: hay que generar uno nuevo';
  if (/cms\.cert\.untrusted|untrusted|cms\.bad/i.test(m)) return 'ARCA no reconoce el certificado (¿es del ambiente correcto: prueba o real?)';
  return 'ARCA: ' + m;
}

function sobreFE(metodo, interior) {
  return `<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:ar="http://ar.gov.afip.dif.FEV1/"><soap:Body><ar:${metodo}>${interior}</ar:${metodo}></soap:Body></soap:Envelope>`;
}
const authXml = (a) => `<ar:Auth><ar:Token>${xmlEsc(a.token)}</ar:Token><ar:Sign>${xmlEsc(a.sign)}</ar:Sign><ar:Cuit>${a.cuit}</ar:Cuit></ar:Auth>`;
async function llamarFE(amb, metodo, interior) {
  const r = await postSoap(urlDe(amb, 'wsfe'), 'http://ar.gov.afip.dif.FEV1/' + metodo, sobreFE(metodo, interior));
  const falla = tag(r.body, 'faultstring');
  if (falla) throw new Error('ARCA: ' + desesc(falla));
  if (r.status >= 500 && !tag(r.body, metodo + 'Result')) throw Object.assign(new Error('ARCA respondió con error ' + r.status), { red: true });
  return r.body;
}
function erroresFE(xml) {
  const errs = tag(xml, 'Errors');
  if (!errs) return null;
  return todos(errs, 'Err').map((e) => `${tag(e, 'Code')}: ${desesc(tag(e, 'Msg') || '')}`).join(' · ');
}

async function feDummy(amb) {
  const x = await llamarFE(amb, 'FEDummy', '');
  return { app: tag(x, 'AppServer'), db: tag(x, 'DbServer'), auth: tag(x, 'AuthServer') };
}
async function ultimoAutorizado(amb, auth, ptoVta, cbteTipo) {
  const x = await llamarFE(amb, 'FECompUltimoAutorizado', `${authXml(auth)}<ar:PtoVta>${ptoVta}</ar:PtoVta><ar:CbteTipo>${cbteTipo}</ar:CbteTipo>`);
  const e = erroresFE(x); if (e) throw new Error('ARCA: ' + e);
  return Number(tag(x, 'CbteNro') || 0);
}
// consulta un comprobante ya emitido (para no duplicar si se cortó la respuesta)
async function consultar(amb, auth, ptoVta, cbteTipo, numero) {
  const x = await llamarFE(amb, 'FECompConsultar', `${authXml(auth)}<ar:FeCompConsReq><ar:CbteTipo>${cbteTipo}</ar:CbteTipo><ar:CbteNro>${numero}</ar:CbteNro><ar:PtoVta>${ptoVta}</ar:PtoVta></ar:FeCompConsReq>`);
  const r = tag(x, 'ResultGet');
  if (!r) return null;
  return { numero, total: Number(tag(r, 'ImpTotal')), docNro: String(tag(r, 'DocNro') || ''), cae: tag(r, 'CodAutorizacion'), caeVto: tag(r, 'FchVto'), fecha: tag(r, 'CbteFch') };
}
// importes con IVA 21 % incluido
function importes(total) {
  const t = Math.round(Number(total) * 100) / 100;
  const neto = Math.round((t / 1.21) * 100) / 100;
  const iva = Math.round((t - neto) * 100) / 100;
  return { total: t, neto, iva };
}
const n2 = (n) => Number(n).toFixed(2);
async function solicitarCAE(amb, auth, f) {
  const det = `<ar:FECAEDetRequest><ar:Concepto>1</ar:Concepto><ar:DocTipo>${f.docTipo}</ar:DocTipo><ar:DocNro>${f.docNro}</ar:DocNro>`
    + `<ar:CbteDesde>${f.numero}</ar:CbteDesde><ar:CbteHasta>${f.numero}</ar:CbteHasta><ar:CbteFch>${f.fecha}</ar:CbteFch>`
    + `<ar:ImpTotal>${n2(f.total)}</ar:ImpTotal><ar:ImpTotConc>0</ar:ImpTotConc><ar:ImpNeto>${n2(f.neto)}</ar:ImpNeto><ar:ImpOpEx>0</ar:ImpOpEx><ar:ImpTrib>0</ar:ImpTrib><ar:ImpIVA>${n2(f.iva)}</ar:ImpIVA>`
    + `<ar:MonId>PES</ar:MonId><ar:MonCotiz>1</ar:MonCotiz><ar:CondicionIVAReceptorId>${f.condIva}</ar:CondicionIVAReceptorId>`
    + `<ar:Iva><ar:AlicIva><ar:Id>${ALIC_21}</ar:Id><ar:BaseImp>${n2(f.neto)}</ar:BaseImp><ar:Importe>${n2(f.iva)}</ar:Importe></ar:AlicIva></ar:Iva></ar:FECAEDetRequest>`;
  const x = await llamarFE(amb, 'FECAESolicitar', `${authXml(auth)}<ar:FeCAEReq><ar:FeCabReq><ar:CantReg>1</ar:CantReg><ar:PtoVta>${f.ptoVta}</ar:PtoVta><ar:CbteTipo>${f.cbteTipo}</ar:CbteTipo></ar:FeCabReq><ar:FeDetReq>${det}</ar:FeDetReq></ar:FeCAEReq>`);
  const resultado = tag(x, 'Resultado');
  const obs = todos(x, 'Obs').map((o) => `${tag(o, 'Code')}: ${desesc(tag(o, 'Msg') || '')}`).join(' · ');
  const errs = erroresFE(x);
  const cae = tag(x, 'CAE');
  if (resultado === 'A' && cae && /^\d{14}$/.test(cae.trim())) return { cae: cae.trim(), caeVto: tag(x, 'CAEFchVto'), obs };
  throw Object.assign(new Error('ARCA rechazó la factura: ' + ([errs, obs].filter(Boolean).join(' · ') || 'sin detalle')), { rechazo: true });
}

// URL del código QR que exige ARCA en el comprobante impreso
function urlQR(f) {
  const d = { ver: 1, fecha: `${f.fecha.slice(0, 4)}-${f.fecha.slice(4, 6)}-${f.fecha.slice(6, 8)}`, cuit: Number(f.cuit), ptoVta: f.ptoVta, tipoCmp: f.cbteTipo, nroCmp: f.numero,
    importe: Number(f.total), moneda: 'PES', ctz: 1, tipoDocRec: f.docTipo, nroDocRec: Number(f.docNro), tipoCodAut: 'E', codAut: Number(f.cae) };
  return 'https://www.arca.gob.ar/fe/qr/?p=' + Buffer.from(JSON.stringify(d)).toString('base64');
}

// CUIT válido (dígito verificador)
function cuitOk(c) {
  const s = String(c || '').replace(/\D/g, '');
  if (s.length !== 11) return false;
  const m = [5, 4, 3, 2, 7, 6, 5, 4, 3, 2];
  let t = 0; for (let i = 0; i < 10; i++) t += Number(s[i]) * m[i];
  let v = 11 - (t % 11); if (v === 11) v = 0; if (v === 10) v = 9;
  return v === Number(s[10]);
}

module.exports = { URLS, CBTE, COND_IVA, generarClave, generarCSR, leerCertificado, firmarCMS, loginWSAA, feDummy, ultimoAutorizado, consultar, solicitarCAE, importes, urlQR, cuitOk, fechaAR };
