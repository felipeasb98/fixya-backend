require('dotenv').config();
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');

const { initSocket } = require('./services/socketService');
const { liberarPagosVencidos } = require('./services/liberarPagosService');
const { revisarReembolsosAbiertos } = require('./services/reembolsosService');
const { enviarAjustesSinRevision } = require('./services/ajustesService');
const { liberarElegidosSinPago } = require('./services/plazoPagoService');
const { errorHandler } = require('./middlewares/errorHandler');
const { rateLimiter } = require('./middlewares/rateLimiter');

const authRoutes = require('./routes/auth');
const usuariosRoutes = require('./routes/usuarios');
const tecnicosRoutes = require('./routes/tecnicos');
const solicitudesRoutes = require('./routes/solicitudes');
const postulacionesRoutes = require('./routes/postulaciones');
const pagosRoutes = require('./routes/pagos');
const ratingsRoutes = require('./routes/ratings');
const notificacionesRoutes = require('./routes/notificaciones');
const uploadRoutes = require('./routes/upload');
const rubrosRoutes = require('./routes/rubros');
const soporteRoutes = require('./routes/soporte');
const fotosRoutes = require('./routes/fotos');
const ticketsRoutes = require('./routes/tickets');

const app = express();
const server = http.createServer(app);

// Railway corre detrás de un proxy — sin esto, Express lee el IP del
// proxy en vez del cliente real, y el rate limiting por IP de abajo
// termina agrupando a todos los usuarios en un solo contador.
app.set('trust proxy', 1);

// Quitar slash final de FRONTEND_URL — un valor con "/" al final rompe
// la comparación exacta de origen que exige CORS (ya pasó dos veces).
const FRONTEND_ORIGIN = (process.env.FRONTEND_URL || '*').replace(/\/+$/, '');

const io = new Server(server, {
  cors: { origin: FRONTEND_ORIGIN, methods: ['GET', 'POST'], credentials: true },
});
initSocket(io);

app.use(helmet());
app.use(cors({ origin: FRONTEND_ORIGIN, credentials: true }));
app.use(morgan(process.env.NODE_ENV === 'production' ? 'combined' : 'dev'));
app.use((req, _res, next) => { req.io = io; next(); });

// Límite estricto solo para login / registro / recuperar contraseña. Renovar
// la sesión (/refresh), /me y /logout quedan con el límite general: si el
// refresh se bloquea, la app cierra la sesión del usuario, y en redes móviles
// muchos usuarios comparten la misma IP.
const limiteAuth = rateLimiter({ max: 10, windowMs: 15 * 60 * 1000 });
const RUTAS_SESION = ['/refresh', '/me', '/logout'];
app.use('/api/auth', (req, res, next) => (RUTAS_SESION.includes(req.path) ? next() : limiteAuth(req, res, next)));
app.use('/api/soporte/login', rateLimiter({ max: 10, windowMs: 15 * 60 * 1000 }));
app.use('/api/pagos/iniciar', rateLimiter({ max: 15, windowMs: 15 * 60 * 1000 }));
app.use('/api/pagos/cobrar-tarjeta', rateLimiter({ max: 15, windowMs: 15 * 60 * 1000 }));
// Fotos: antes del límite general — una pantalla con varias fotos (o soporte
// revisando disputas) no debe gastar el cupo de 200 consultas del usuario.
app.use('/api/fotos', rateLimiter({ max: 1000, windowMs: 15 * 60 * 1000 }), fotosRoutes);
app.use('/api', rateLimiter({ max: 200, maxConSesion: 600, windowMs: 15 * 60 * 1000 }));

// El cuerpo se lee después de los límites, y es chico: solo el registro de técnico
// manda archivos grandes en JSON (cédula y certificado). Las fotos van por /upload
app.use('/api/auth/registro/tecnico', express.json({ limit: '10mb' }));
app.use(express.json({ limit: '200kb' }));
app.use(express.urlencoded({ extended: true, limit: '200kb' }));

app.use('/api/auth', authRoutes);
app.use('/api/usuarios', usuariosRoutes);
app.use('/api/tecnicos', tecnicosRoutes);
app.use('/api/solicitudes', solicitudesRoutes);
app.use('/api/postulaciones', postulacionesRoutes);
app.use('/api/pagos', pagosRoutes);
app.use('/api/ratings', ratingsRoutes);
app.use('/api/notificaciones', notificacionesRoutes);
app.use('/api/upload', uploadRoutes);
app.use('/api/rubros', rubrosRoutes); // público — sin autenticación
app.use('/api/soporte', soporteRoutes);
app.use('/api/soporte-tickets', ticketsRoutes);

app.get('/health', (_req, res) => {
  res.json({ status: 'ok', env: process.env.NODE_ENV, timestamp: new Date().toISOString() });
});

app.use((_req, res) => res.status(404).json({ error: 'Ruta no encontrada' }));
app.use(errorHandler);

// Una tarea que falla sin atrapar no debe botar el servidor: queda en el log
process.on('unhandledRejection', (motivo) => console.error('[sin atrapar]', motivo?.stack || motivo));

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log('FixYa Backend corriendo en puerto ' + PORT);
  console.log('Entorno: ' + process.env.NODE_ENV);
  console.log('Health: http://localhost:' + PORT + '/health');

  // Liberación automática de pagos (48 hrs post-confirmación) — se revisa
  // cada 15 min mientras el servidor esté vivo, sin necesitar cron externo.
  liberarPagosVencidos(io);
  setInterval(() => liberarPagosVencidos(io), 15 * 60 * 1000);
  revisarReembolsosAbiertos(io);
  setInterval(() => revisarReembolsosAbiertos(io), 15 * 60 * 1000);
  // Ajustes de tarifa que soporte no respondió en 15 min: pasan al cliente
  enviarAjustesSinRevision(io);
  setInterval(() => enviarAjustesSinRevision(io), 60 * 1000);
  // Técnico elegido y sin pago pasado el plazo: queda libre
  liberarElegidosSinPago(io);
  setInterval(() => liberarElegidosSinPago(io), 60 * 1000);
});

module.exports = { app, server, io };
