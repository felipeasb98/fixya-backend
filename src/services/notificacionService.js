const prisma = require('../lib/prisma');

const {
  emitirATecnico,
  emitirAUsuario,
  emitirATecnicosDisponibles,
  connectedTecnicos,
  connectedUsers,
} = require('./socketService');
const { direccionAproximada, coordAproximada } = require('../utils/direccion');
const { desglosarPagoCliente } = require('../utils/helpers');
const { tecnicosOcupados } = require('../utils/ocupado');
const { tecnicosSuspendidos } = require('../utils/sanciones');
const { requiereSec, secVigente } = require('../utils/sec');
const { solicitudesVetadas } = require('../utils/vetos');



// El aviso guardado de un trabajo. Cada técnico ve lo que él recibiría, nunca lo que paga el cliente
function avisoDeTrabajo({ id, comisionPct }, solicitud) {
  return {
    destinoId: id,
    destinoTipo: 'tecnico',
    titulo: `Nuevo trabajo: ${solicitud.trabajo}`,
    cuerpo: `${solicitud.urgencia === 'emergencia' ? '🚨 EMERGENCIA · ' : ''}$${desglosarPagoCliente(solicitud.totalEstimado, comisionPct ?? 10).alTecnico.toLocaleString('es-CL')} · ${solicitud.comuna || 'Sin ubicación'}`,
    tipo: 'nueva_solicitud',
    data: { solicitudId: solicitud.id },
  };
}

// El técnico volvió a estar disponible: quedan en su lista los avisos de los pedidos sin
// asignar que puede tomar y de los que no tiene aviso ni postulación. Mismas reglas que al
// crearse un pedido; como mucho los 30 más recientes. Sin push: tiene la app en la mano.
async function avisarTrabajosSinAsignar(tecnicoId) {
  const t = await prisma.tecnico.findUnique({
    where: { id: tecnicoId },
    select: { id: true, activo: true, comisionPct: true, secVerificado: true, secVencimiento: true, rubros: { select: { rubroId: true } } },
  });
  if (!t?.activo || !t.rubros.length) return 0;
  if ((await tecnicosSuspendidos([tecnicoId])).has(tecnicoId)) return 0;

  const ocupado = (await tecnicosOcupados([tecnicoId])).has(tecnicoId);
  const vetadas = await solicitudesVetadas(tecnicoId);
  const previos = await prisma.notificacion.findMany({
    where: { destinoId: tecnicoId, tipo: 'nueva_solicitud' },
    select: { data: true },
  });
  const yaAvisadas = previos.map(a => a.data?.solicitudId).filter(Boolean);

  let pedidos = await prisma.solicitud.findMany({
    where: {
      id: { notIn: [...vetadas, ...yaAvisadas] },
      estado: { in: ['PENDIENTE', 'CON_POSTULANTES'] },
      rubroId: { in: t.rubros.map(r => r.rubroId) },
      postulaciones: { none: { tecnicoId } },
      // Con un trabajo inmediato asignado solo puede tomar agendados
      ...(ocupado && { agendado: true }),
    },
    include: { rubro: { select: { nombre: true } } },
    orderBy: { createdAt: 'desc' },
    take: 30,
  });
  pedidos = pedidos.filter(s => !requiereSec(s.trabajo, s.rubro?.nombre) || secVigente(t));
  if (!pedidos.length) return 0;

  const ahora = Date.now();
  await prisma.notificacion.createMany({
    // El pedido más nuevo queda arriba de la lista
    data: pedidos.map((s, i) => ({ ...avisoDeTrabajo(t, s), createdAt: new Date(ahora - i) })),
  });
  return pedidos.length;
}

// ─────────────────────────────────────────────
// Notificar a técnicos disponibles cuando
// se crea una nueva solicitud
// ─────────────────────────────────────────────
async function notificarTecnicos(io, solicitud, { excluirIds = [] } = {}) {
  // Buscar técnicos disponibles con el rubro correspondiente
  let tecnicos = await prisma.tecnico.findMany({
    where: {
      // excluirIds: quienes cancelaron no reciben de vuelta el mismo trabajo
      id: { notIn: excluirIds },
      activo: true,
      // Lo decide su interruptor, no que tenga la app abierta: con la app cerrada igual
      // queda el aviso guardado (y el push)
      pausadoAt: null,
      rubros: { some: { rubroId: solicitud.rubroId } },
    },
    select: { id: true, fcmToken: true, latitud: true, longitud: true, comisionPct: true, secVerificado: true, secVencimiento: true },
  });

  // Un trabajo SEC solo se le avisa a quien puede tomarlo (certificación vigente)
  const rubro = solicitud.rubro
    || await prisma.rubro.findUnique({ where: { id: solicitud.rubroId }, select: { nombre: true } });
  if (requiereSec(solicitud.trabajo, rubro?.nombre)) tecnicos = tecnicos.filter(t => secVigente(t));

  // A un técnico suspendido no se le avisan trabajos nuevos
  const suspendidos = await tecnicosSuspendidos(tecnicos.map(t => t.id));
  tecnicos = tecnicos.filter(t => !suspendidos.has(t.id));

  // Un pedido inmediato no se le avisa a quien ya tiene otro inmediato
  if (!solicitud.agendado) {
    const ocupados = await tecnicosOcupados(tecnicos.map(t => t.id));
    tecnicos = tecnicos.filter(t => !ocupados.has(t.id));
  }

  if (tecnicos.length === 0) return;

  const tecnicoIds = tecnicos.map(t => t.id);

  // Emitir via Socket.io a los conectados
  emitirATecnicosDisponibles(tecnicoIds, 'nueva:solicitud', {
    solicitudId: solicitud.id,
    codigo: solicitud.codigo,
    trabajo: solicitud.trabajo,
    urgencia: solicitud.urgencia,
    comuna: solicitud.comuna,
    // Antes del pago el técnico solo ve la calle con rango de numeración
    // y coordenadas aproximadas (ver utils/direccion.js).
    direccion: direccionAproximada(solicitud.direccion, solicitud.comuna),
    direccionAproximada: true,
    totalEstimado: solicitud.totalEstimado,
    moBase: solicitud.moBase,
    matEstimado: solicitud.matEstimado,
    rubro: solicitud.rubro?.nombre || '',
    latitud: coordAproximada(solicitud.latitud),
    longitud: coordAproximada(solicitud.longitud),
    descripcion: solicitud.descripcion || '',
    fotosProblema: solicitud.fotosProblema || [],
    agendado: !!solicitud.agendado,
    fechaAgendada: solicitud.fechaAgendada || null,
    bloqueHorario: solicitud.bloqueHorario || null,
  });

  // Guardar notificación en BD para cada técnico
  await prisma.notificacion.createMany({
    data: tecnicos.map(t => avisoDeTrabajo(t, solicitud)),
  });

  // Push notifications (Firebase FCM)
  const tokensConFCM = tecnicos.filter(t => t.fcmToken).map(t => t.fcmToken);
  if (tokensConFCM.length > 0) {
    await enviarPushBatch(tokensConFCM, {
      title: `🔧 Nuevo trabajo disponible`,
      body: `${solicitud.trabajo} · ${solicitud.comuna || ''}`,
      data: { tipo: 'nueva_solicitud', solicitudId: solicitud.id },
    });
  }
}

// ─────────────────────────────────────────────
// Notificar a un usuario específico
// ─────────────────────────────────────────────
async function notificarUsuario(io, usuarioId, payload) {
  // Socket en tiempo real
  emitirAUsuario(usuarioId, `notif:${payload.tipo}`, payload);

  // Guardar en BD
  await prisma.notificacion.create({
    data: {
      destinoId: usuarioId,
      destinoTipo: 'usuario',
      titulo: payload.titulo,
      cuerpo: payload.cuerpo,
      tipo: payload.tipo,
      data: { solicitudId: payload.solicitudId },
    },
  });

  // Push si tiene FCM token
  const usuario = await prisma.usuario.findUnique({
    where: { id: usuarioId },
    select: { fcmToken: true },
  });
  if (usuario?.fcmToken) {
    await enviarPush(usuario.fcmToken, {
      title: payload.titulo,
      body: payload.cuerpo,
      data: { tipo: payload.tipo, solicitudId: payload.solicitudId },
    });
  }
}

// ─────────────────────────────────────────────
// Notificar a un técnico específico
// ─────────────────────────────────────────────
async function notificarTecnico(io, tecnicoId, payload) {
  emitirATecnico(tecnicoId, `notif:${payload.tipo}`, payload);

  await prisma.notificacion.create({
    data: {
      destinoId: tecnicoId,
      destinoTipo: 'tecnico',
      titulo: payload.titulo,
      cuerpo: payload.cuerpo,
      tipo: payload.tipo,
      data: { solicitudId: payload.solicitudId },
    },
  });

  const tecnico = await prisma.tecnico.findUnique({
    where: { id: tecnicoId },
    select: { fcmToken: true },
  });
  if (tecnico?.fcmToken) {
    await enviarPush(tecnico.fcmToken, {
      title: payload.titulo,
      body: payload.cuerpo,
      data: { tipo: payload.tipo, solicitudId: payload.solicitudId },
    });
  }
}

// Mensaje de chat: el aviso en vivo ya lo manda el socket; aquí solo el push
// cuando el destinatario no tiene la app abierta (sin guardar nada en BD).
async function notificarMensajeChat({ destinoRol, destinoId, texto }) {
  const conectados = destinoRol === 'tecnico' ? connectedTecnicos : connectedUsers;
  if (conectados.has(destinoId)) return;
  const modelo = destinoRol === 'tecnico' ? prisma.tecnico : prisma.usuario;
  const d = await modelo.findUnique({ where: { id: destinoId }, select: { fcmToken: true } });
  if (d && d.fcmToken) {
    await enviarPush(d.fcmToken, { title: '💬 Nuevo mensaje', body: String(texto).slice(0, 100), data: { tipo: 'chat' } });
  }
}

// ─────────────────────────────────────────────
// Firebase FCM — envío de push notification
// ─────────────────────────────────────────────
// Al tocar la notificación en el navegador se abre la app
const APP_URL = process.env.FRONTEND_APP_URL || 'https://felipeasb98.github.io/fixya-app/app.html';
// Códigos de FCM que significan "ese teléfono ya no existe / desinstaló / bloqueó"
const TOKENS_INVALIDOS = ['messaging/registration-token-not-registered', 'messaging/invalid-registration-token'];

async function enviarPush(token, { title, body, data = {} }) {
  if (!token) return;
  try {
    const admin = getFirebaseAdmin();
    if (!admin) return;

    await admin.messaging().send({
      token,
      notification: { title, body },
      data: Object.fromEntries(Object.entries(data).map(([k, v]) => [k, String(v)])),
      android: { priority: 'high' },
      apns: { payload: { aps: { sound: 'default', badge: 1 } } },
      webpush: { fcmOptions: { link: APP_URL }, headers: { Urgency: 'high' } },
    });
  } catch (err) {
    console.error('[FCM] Error enviando push:', err.code || '', err.message);
    // Token muerto: borrarlo para no seguir intentando (el teléfono se
    // registra de nuevo la próxima vez que abra la app)
    if (TOKENS_INVALIDOS.includes(err.code)) {
      await Promise.allSettled([
        prisma.usuario.updateMany({ where: { fcmToken: token }, data: { fcmToken: null } }),
        prisma.tecnico.updateMany({ where: { fcmToken: token }, data: { fcmToken: null } }),
      ]);
    }
  }
}

async function enviarPushBatch(tokens, payload) {
  await Promise.allSettled(tokens.map(t => enviarPush(t, payload)));
}

// ─────────────────────────────────────────────
// Singleton Firebase Admin
// ─────────────────────────────────────────────
let _firebaseAdmin;
function getFirebaseAdmin() {
  if (_firebaseAdmin) return _firebaseAdmin;
  if (!process.env.FIREBASE_PROJECT_ID) return null;

  try {
    const admin = require('firebase-admin');
    if (admin.apps.length === 0) {
      admin.initializeApp({
        credential: admin.credential.cert({
          projectId: process.env.FIREBASE_PROJECT_ID,
          privateKey: process.env.FIREBASE_PRIVATE_KEY?.replace(/\\n/g, '\n'),
          clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
        }),
        storageBucket: process.env.FIREBASE_STORAGE_BUCKET,
      });
    }
    _firebaseAdmin = admin;
    return admin;
  } catch (err) {
    console.error('[Firebase] No se pudo inicializar:', err.message);
    return null;
  }
}

// Un pedido dejó de estar disponible (o volvió): los técnicos conectados de su rubro
// recargan la lista de disponibles y los avisos, para que desaparezca (o reaparezca) sin
// salir de la pantalla. Va a todos ellos y no solo a quienes guardan el aviso: también lo
// ve en la lista quien borró el aviso o estaba apagado cuando entró el pedido
async function actualizarAvisosDeTrabajo(solicitudId) {
  try {
    const conectados = [...connectedTecnicos.keys()];
    if (!conectados.length) return;
    const pedido = await prisma.solicitud.findUnique({ where: { id: solicitudId }, select: { rubroId: true } });
    if (!pedido) return;
    const delRubro = await prisma.tecnicoRubro.findMany({
      where: { rubroId: pedido.rubroId, tecnicoId: { in: conectados } },
      select: { tecnicoId: true },
    });
    delRubro.forEach(t => emitirATecnico(t.tecnicoId, 'notif:trabajos_cambiaron', {}));
  } catch (err) {
    console.error('[Avisos] no se pudo avisar el cambio:', err.message);
  }
}

module.exports = { notificarTecnicos, notificarUsuario, notificarTecnico, notificarMensajeChat, actualizarAvisosDeTrabajo, avisarTrabajosSinAsignar };
