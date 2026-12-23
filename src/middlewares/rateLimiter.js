const rateLimit = require('express-rate-limit');
const { verifyAccessToken } = require('../utils/jwt');

// Quién hace la consulta, si trae una sesión con firma válida
function sesionDe(req) {
  const auth = req.headers.authorization || '';
  if (!auth.startsWith('Bearer ')) return null;
  try {
    const p = verifyAccessToken(auth.slice(7));
    return `${p.rol}:${p.id}`;
  } catch {
    return null;
  }
}

// `maxConSesion`: con sesión el cupo es de cada persona (en redes móviles muchas
// comparten la IP); sin sesión, `max` por IP
function rateLimiter(options = {}) {
  const max = options.max || 100;
  return rateLimit({
    windowMs: options.windowMs || 15 * 60 * 1000,
    max: options.maxConSesion ? (req) => (sesionDe(req) ? options.maxConSesion : max) : max,
    ...(options.maxConSesion && { keyGenerator: (req) => sesionDe(req) || req.ip }),
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Demasiadas solicitudes. Intenta en unos minutos.' },
  });
}

module.exports = { rateLimiter };
