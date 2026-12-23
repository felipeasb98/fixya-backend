const { AppError } = require('../utils/AppError');

function errorHandler(err, req, res, _next) {
  let status  = err.statusCode || err.status || 500;
  let message = err.message || 'Error interno del servidor';
  if (err.type === 'entity.too.large') message = 'Lo que estás enviando es demasiado grande.';
  if (err.name === 'MulterError') {
    status = 422;
    message = err.code === 'LIMIT_FILE_SIZE' ? 'La foto es demasiado grande (máximo 8 MB).' : 'No se pudo recibir la foto.';
  }

  // Los errores propios (AppError) y los 4xx traen un mensaje para la persona. Los demás
  // pueden revelar cómo está hecho el servidor o la base: van solo al log
  const visible = err instanceof AppError || status < 500;
  if (!visible) console.error(`[ERROR] ${status} ${req.method} ${req.path}:`, err.stack || err.message);

  res.status(status).json({
    error: visible ? message : 'Error interno del servidor',
    ...(process.env.NODE_ENV === 'development' && { stack: err.stack }),
  });
}

module.exports = { errorHandler };
