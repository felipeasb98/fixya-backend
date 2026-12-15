// ── authenticate.js ────────────────────────────────────────────
const { verifyAccessToken } = require('../utils/jwt');
const { AppError } = require('../utils/AppError');
const { sesionCerrada } = require('../utils/sesiones');

async function authenticate(req, _res, next) {
  const auth = req.headers.authorization;
  if (!auth || !auth.startsWith('Bearer ')) {
    return next(new AppError('Token de autenticación requerido', 401));
  }
  let payload;
  try {
    payload = verifyAccessToken(auth.split(' ')[1]);
  } catch {
    return next(new AppError('Token inválido o expirado', 401));
  }
  try {
    if (await sesionCerrada(payload)) return next(new AppError('Tu contraseña cambió. Ingresa nuevamente.', 401));
  } catch (err) { return next(err); } // fallo de la base: 500, la app conserva la sesión
  req.user = payload; // { id, rol }
  next();
}

module.exports = { authenticate };
