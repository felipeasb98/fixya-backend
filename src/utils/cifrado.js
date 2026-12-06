const crypto = require('crypto');

// Cifrado en reposo (AES-256-GCM) para datos sensibles, hoy el número de
// cuenta bancaria de los técnicos. Formato guardado: enc:v1:<iv>:<tag>:<datos>
// (base64). La clave sale de DATA_ENCRYPTION_KEY; si no está definida se usa
// JWT_SECRET. Al descifrar se prueban ambas, así definir DATA_ENCRYPTION_KEY
// después no deja ilegibles los datos ya guardados.
const PREFIJO = 'enc:v1:';

function claves() {
  return [process.env.DATA_ENCRYPTION_KEY, process.env.JWT_SECRET]
    .filter(Boolean)
    .map(k => crypto.createHash('sha256').update(String(k)).digest());
}

function estaCifrado(valor) {
  return typeof valor === 'string' && valor.startsWith(PREFIJO);
}

function cifrar(texto) {
  if (texto == null || texto === '') return texto;
  const [clave] = claves();
  if (!clave) throw new Error('Falta DATA_ENCRYPTION_KEY (o JWT_SECRET) para cifrar');
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', clave, iv);
  const datos = Buffer.concat([c.update(String(texto), 'utf8'), c.final()]);
  return PREFIJO + [iv, c.getAuthTag(), datos].map(b => b.toString('base64')).join(':');
}

// Devuelve el texto original. Un valor sin el prefijo es un dato antiguo sin
// cifrar y se devuelve tal cual (se cifra la próxima vez que se guarde).
function descifrar(valor) {
  if (!estaCifrado(valor)) return valor;
  const [iv, tag, datos] = valor.slice(PREFIJO.length).split(':').map(s => Buffer.from(s, 'base64'));
  for (const clave of claves()) {
    try {
      const d = crypto.createDecipheriv('aes-256-gcm', clave, iv);
      d.setAuthTag(tag);
      return Buffer.concat([d.update(datos), d.final()]).toString('utf8');
    } catch { /* probar la siguiente clave */ }
  }
  throw new Error('No se pudo descifrar el dato (clave distinta a la usada al guardarlo)');
}

module.exports = { cifrar, descifrar, estaCifrado };
