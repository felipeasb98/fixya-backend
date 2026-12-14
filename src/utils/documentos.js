// Cédula y certificado SEC que sube un técnico al registrarse. Se guardan en la tabla
// `fotos` con un tipo privado: la ruta pública de fotos no los entrega, solo soporte
// (GET /api/soporte/documentos/:id).
const crypto = require('crypto');
const { AppError } = require('./AppError');

const TIPOS_PRIVADOS = ['cedula', 'sec_registro'];
const RUTA_PRIVADA = '/api/soporte/documentos/';
const MAX_BYTES = 5 * 1024 * 1024;

// El tipo se decide por los primeros bytes: lo que declare la app se puede falsear
function mimeReal(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) return 'image/jpeg';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47) return 'image/png';
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (buf.toString('ascii', 0, 5) === '%PDF-') return 'application/pdf';
  return null;
}

// base64 → { mime, datos, tamano }. nombre: para el mensaje de error
function leerDocumento(b64, nombre) {
  if (typeof b64 !== 'string' || !b64) throw new AppError(`Falta el archivo de ${nombre}`, 422);
  const pesado = new AppError(`El archivo de ${nombre} pesa más de 5 MB`, 422);
  if (b64.length > MAX_BYTES * 1.4) throw pesado;
  const datos = Buffer.from(b64, 'base64');
  if (datos.length > MAX_BYTES) throw pesado;
  const mime = mimeReal(datos);
  if (!mime) throw new AppError(`El archivo de ${nombre} debe ser una foto (JPG o PNG) o un PDF`, 422);
  return { mime, datos, tamano: datos.length };
}

const nuevoDocumento = (doc, tipo, tecnicoId) => ({
  id: crypto.randomBytes(24).toString('hex'), ...doc, tipo, subidoPorId: tecnicoId, subidoPorRol: 'tecnico',
});

const urlDocumento = (id) =>
  (process.env.BACKEND_URL || 'https://fixya-backend-production.up.railway.app').replace(/\/+$/, '') + RUTA_PRIVADA + id;

const esDocumentoPrivado = (url) => String(url || '').includes(RUTA_PRIVADA);

module.exports = { TIPOS_PRIVADOS, leerDocumento, nuevoDocumento, urlDocumento, esDocumentoPrivado };
