const { verifyAccessToken } = require('../utils/jwt');
const prisma = require('../lib/prisma');
const { sesionCerrada } = require('../utils/sesiones');
const { contieneContacto, AVISO_CONTACTO } = require('../utils/contacto');
const { chatAbierto, AVISO_CHAT_CERRADO } = require('../utils/chat');

const connectedUsers   = new Map();
const connectedTecnicos = new Map();
let _io;
const MAX_AVISOS_POR_MINUTO = 300;
const MAX_CONEXIONES_POR_CUENTA = 10;

function initSocket(io) {
  _io = io;

  io.use(async (socket, next) => {
    const token = socket.handshake.auth?.token || socket.handshake.query?.token;
    if (!token) return next(new Error('Token requerido'));
    let payload;
    try {
      payload = verifyAccessToken(token);
    } catch {
      return next(new Error('Token invalido'));
    }
    try {
      // Mismo mensaje que un token vencido: la app intenta renovarlo y, rechazada, pide ingresar
      if (await sesionCerrada(payload)) return next(new Error('Token invalido'));
    } catch {
      return next(new Error('No se pudo verificar la sesión'));
    }
    socket.userId  = payload.id;
    socket.userRol = payload.rol;
    next();
  });

  io.on('connection', (socket) => {
    const { userId, userRol } = socket;

    const map = userRol === 'tecnico' ? connectedTecnicos : connectedUsers;
    if (!map.has(userId)) map.set(userId, new Set());
    // Una cuenta no necesita decenas de conexiones abiertas a la vez
    if (map.get(userId).size >= MAX_CONEXIONES_POR_CUENTA) return socket.disconnect(true);
    map.get(userId).add(socket.id);
    socket.join(userRol + ':' + userId);

    // Tope de avisos por conexión: los que pasen se descartan (cada uno puede costar una consulta)
    let desde = Date.now(), recibidos = 0;
    socket.use((_evento, next) => {
      if (Date.now() - desde > 60000) { desde = Date.now(); recibidos = 0; }
      if (++recibidos <= MAX_AVISOS_POR_MINUTO) next();
    });

    // GPS del técnico. Solo se emite a la sala de un pedido que tiene asignado: antes
    // cualquier técnico podía mandar posiciones falsas a la sala de cualquier cliente.
    // El resultado se recuerda un rato por conexión para no consultar la base en cada punto.
    const trabajos = new Map();
    // Lo que llega por el socket no es de fiar: un dato mal formado, leído fuera del
    // try, botaba el servidor completo
    socket.on('tecnico:gps', async (payload) => {
      try {
        if (userRol !== 'tecnico') return;
        const { lat, lng, solicitudId } = payload || {};
        if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return;
        updateTecnicoGPS(userId, lat, lng);
        if (typeof solicitudId !== 'string' || !solicitudId) return;
        if (!(await esTrabajoDe(trabajos, userId, solicitudId))) return;
        io.to('solicitud:' + solicitudId).emit('tecnico:ubicacion', {
          tecnicoId: userId, lat, lng, timestamp: new Date().toISOString(),
        });
      } catch { /* un punto de GPS perdido no es un error */ }
    });

    // Unirse a sala de solicitud (con validación de acceso)
    socket.on('solicitud:join', async (solicitudId) => {
      try {
        if (typeof solicitudId !== 'string') return;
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
      if (typeof solicitudId === 'string') socket.leave('solicitud:' + solicitudId);
    });

    // Chat cliente ↔ técnico. Antes el servidor no hacía nada con este evento y
    // los mensajes nunca llegaban al otro teléfono.
    //  · solo participantes del trabajo, con el pago en escrow y desde que el
    //    técnico va en camino; no se pueden enviar teléfonos ni direcciones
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
        if (!chatAbierto(s)) return responder({ ok: false, error: AVISO_CHAT_CERRADO });
        if (contieneContacto(texto)) return responder({ ok: false, error: AVISO_CONTACTO });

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

    // La disponibilidad ya no se toca desde el socket: conectarse o cerrar la app no la
    // cambia. La cambia el técnico con su interruptor (PATCH /tecnicos/perfil).
    socket.on('disconnect', () => {
      const m = userRol === 'tecnico' ? connectedTecnicos : connectedUsers;
      if (m.has(userId)) {
        m.get(userId).delete(socket.id);
        if (m.get(userId).size === 0) m.delete(userId);
      }
    });
  });
}

// ¿Este pedido está asignado a este técnico? Con `cache` (un Map por conexión) recuerda
// la respuesta 2 minutos; sin él consulta siempre. Los puntos de GPS llegan cada pocos segundos.
const RECUERDO_TRABAJO_MS = 2 * 60 * 1000;
async function esTrabajoDe(cache, tecnicoId, solicitudId) {
  const ahora = Date.now();
  const previo = cache && cache.get(solicitudId);
  if (previo && ahora - previo.t < RECUERDO_TRABAJO_MS) return previo.ok;
  const s = await prisma.solicitud.findFirst({ where: { id: solicitudId, tecnicoId }, select: { id: true } });
  if (cache) {
    if (cache.size >= 50) cache.clear(); // un cliente malicioso no puede llenar la memoria con ids
    cache.set(solicitudId, { ok: !!s, t: ahora });
  }
  return !!s;
}

// Helpers internos — usan el singleton, sin disconnect
function updateTecnicoGPS(tecnicoId, lat, lng) {
  prisma.tecnico.update({
    where: { id: tecnicoId },
    data: { latitud: lat, longitud: lng, ubicacionAt: new Date() },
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
  esTrabajoDe,
  connectedTecnicos,
  connectedUsers,
};
