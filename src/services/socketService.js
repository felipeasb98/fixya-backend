const { verifyAccessToken } = require('../utils/jwt');
const prisma = require('../lib/prisma');

const connectedUsers   = new Map();
const connectedTecnicos = new Map();
let _io;

function initSocket(io) {
  _io = io;

  io.use((socket, next) => {
    const token = socket.handshake.auth?.token || socket.handshake.query?.token;
    if (!token) return next(new Error('Token requerido'));
    try {
      const payload = verifyAccessToken(token);
      socket.userId  = payload.id;
      socket.userRol = payload.rol;
      next();
    } catch {
      next(new Error('Token invalido'));
    }
  });

  io.on('connection', (socket) => {
    const { userId, userRol } = socket;

    const map = userRol === 'tecnico' ? connectedTecnicos : connectedUsers;
    if (!map.has(userId)) map.set(userId, new Set());
    map.get(userId).add(socket.id);
    socket.join(userRol + ':' + userId);

    // GPS del técnico
    socket.on('tecnico:gps', ({ lat, lng, solicitudId } = {}) => {
      if (userRol !== 'tecnico') return;
      if (solicitudId) {
        io.to('solicitud:' + solicitudId).emit('tecnico:ubicacion', {
          tecnicoId: userId, lat, lng, timestamp: new Date().toISOString(),
        });
      }
      updateTecnicoGPS(userId, lat, lng);
    });

    // Unirse a sala de solicitud (con validación de acceso)
    socket.on('solicitud:join', async (solicitudId) => {
      try {
        const solicitud = await prisma.solicitud.findUnique({
          where: { id: solicitudId },
          select: {
            usuarioId: true,
            tecnicoId: true,
            postulaciones: { select: { tecnicoId: true } },
          },
        });
        if (!solicitud) return;

        const esCliente    = userRol === 'usuario' && solicitud.usuarioId === userId;
        const esTecnico    = userRol === 'tecnico' && solicitud.tecnicoId === userId;
        const esPostulante = userRol === 'tecnico' &&
          solicitud.postulaciones.some(p => p.tecnicoId === userId);

        if (esCliente || esTecnico || esPostulante) {
          socket.join('solicitud:' + solicitudId);
        }
      } catch { /* ignorar errores de BD */ }
    });

    socket.on('solicitud:leave', (solicitudId) => {
      socket.leave('solicitud:' + solicitudId);
    });

    // Chat cliente ↔ técnico. Antes el servidor no hacía nada con este evento y
    // los mensajes nunca llegaban al otro teléfono.
    //  · solo participantes del trabajo, y solo con el pago en escrow (antes del
    //    pago el técnico no debe poder contactar al cliente por fuera de FixYa)
    //  · se guarda en mensajes_chat y se envía a la sala personal del otro
    socket.on('chat:mensaje', async (payload = {}, ack) => {
      const responder = (r) => { if (typeof ack === 'function') ack(r); };
      try {
        const solicitudId = String(payload.solicitudId || '');
        const texto = String(payload.texto || '').trim().slice(0, 1000);
        if (!solicitudId || !texto) return responder({ ok: false, error: 'Mensaje vacío' });

        // Máximo 20 mensajes por minuto por conexión
        const ahora = Date.now();
        socket.chatTs = (socket.chatTs || []).filter(t => ahora - t < 60000);
        if (socket.chatTs.length >= 20) return responder({ ok: false, error: 'Estás enviando muy rápido. Espera un momento.' });
        socket.chatTs.push(ahora);

        const s = await prisma.solicitud.findUnique({
          where: { id: solicitudId },
          select: { usuarioId: true, tecnicoId: true, estado: true, pagos: { select: { escrowAt: true } } },
        });
        const esCliente = userRol === 'usuario' && s && s.usuarioId === userId;
        const esTecnico = userRol === 'tecnico' && s && s.tecnicoId === userId;
        if (!esCliente && !esTecnico) return responder({ ok: false, error: 'No participas en este trabajo' });
        if (!s.pagos.some(p => p.escrowAt) || !['CONFIRMADO', 'EN_CAMINO', 'EN_TRABAJO'].includes(s.estado)) {
          return responder({ ok: false, error: 'El chat se habilita cuando el trabajo está pagado y en curso' });
        }

        const msg = await prisma.mensajeChat.create({ data: { solicitudId, autorRol: userRol, autorId: userId, texto } });
        const data = { id: msg.id, solicitudId, autorRol: userRol, texto, creadoAt: msg.createdAt };
        if (esCliente) emitirATecnico(s.tecnicoId, 'chat:mensaje', data);
        else emitirAUsuario(s.usuarioId, 'chat:mensaje', data);

        // Si el otro no tiene la app abierta, push (carga perezosa: evita el ciclo con notificacionService)
        require('./notificacionService')
          .notificarMensajeChat({ destinoRol: esCliente ? 'tecnico' : 'usuario', destinoId: esCliente ? s.tecnicoId : s.usuarioId, texto })
          .catch(() => {});

        responder({ ok: true, mensaje: data });
      } catch (err) {
        console.error('[chat] error:', err.message);
        responder({ ok: false, error: 'No se pudo enviar el mensaje' });
      }
    });

    // Toggle disponibilidad técnico
    socket.on('tecnico:disponible', (disponible) => {
      if (userRol !== 'tecnico') return;
      updateTecnicoDisponible(userId, disponible);
      socket.emit('tecnico:disponible:ok', { disponible });
    });

    socket.on('disconnect', () => {
      const m = userRol === 'tecnico' ? connectedTecnicos : connectedUsers;
      if (m.has(userId)) {
        m.get(userId).delete(socket.id);
        if (m.get(userId).size === 0) {
          m.delete(userId);
          if (userRol === 'tecnico') updateTecnicoDisponible(userId, false);
        }
      }
    });
  });
}

// Helpers internos — usan el singleton, sin disconnect
function updateTecnicoGPS(tecnicoId, lat, lng) {
  prisma.tecnico.update({
    where: { id: tecnicoId },
    data: { latitud: lat, longitud: lng, ubicacionAt: new Date() },
  }).catch(() => {});
}

function updateTecnicoDisponible(tecnicoId, disponible) {
  prisma.tecnico.update({
    where: { id: tecnicoId },
    data: { disponible },
  }).catch(() => {});
}

// Emitters
function emitirATecnico(tecnicoId, evento, data) {
  if (_io) _io.to('tecnico:' + tecnicoId).emit(evento, data);
}

function emitirAUsuario(usuarioId, evento, data) {
  if (_io) _io.to('usuario:' + usuarioId).emit(evento, data);
}

function emitirATecnicosDisponibles(tecnicoIds, evento, data) {
  if (!_io) return;
  tecnicoIds.forEach(id => {
    if (connectedTecnicos.has(id)) _io.to('tecnico:' + id).emit(evento, data);
  });
}

function emitirASolicitud(solicitudId, evento, data) {
  if (_io) _io.to('solicitud:' + solicitudId).emit(evento, data);
}

module.exports = {
  initSocket,
  emitirATecnico,
  emitirAUsuario,
  emitirATecnicosDisponibles,
  emitirASolicitud,
  connectedTecnicos,
  connectedUsers,
};
