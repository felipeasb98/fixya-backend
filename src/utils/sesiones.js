// Cambiar la contraseña cierra las sesiones abiertas: la cuenta guarda desde cuándo
// valen (sesionesDesde) y se rechaza todo token emitido antes. Solo clientes y técnicos:
// las cuentas de soporte no tienen cambio de contraseña.
const prisma = require('../lib/prisma');

const RECUERDO_MS = 60 * 1000;
const recordado = new Map(); // 'rol:id' → { desde, t }

// `iat` del token viene en segundos
const emitidoAntes = (iat, sesionesDesde) =>
  !!sesionesDesde && iat < Math.floor(new Date(sesionesDesde).getTime() / 1000);

// Se usa en cada llamada y en cada conexión de socket: la fecha se recuerda 1 minuto
// para no consultar la base cada vez
async function sesionCerrada({ id, rol, iat }) {
  if (rol !== 'usuario' && rol !== 'tecnico') return false;
  const clave = rol + ':' + id;
  let r = recordado.get(clave);
  if (!r || Date.now() - r.t >= RECUERDO_MS) {
    const cuenta = await prisma[rol].findUnique({ where: { id }, select: { sesionesDesde: true } });
    if (recordado.size >= 5000) recordado.clear();
    r = { desde: cuenta?.sesionesDesde || null, t: Date.now() };
    recordado.set(clave, r);
  }
  return emitidoAntes(iat, r.desde);
}

// Al cambiar la contraseña, para que rija de inmediato
const olvidarSesion = (rol, id) => recordado.delete(rol + ':' + id);

module.exports = { sesionCerrada, olvidarSesion, emitidoAntes };
