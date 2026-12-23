const prisma = require('../lib/prisma');
const { validationResult } = require('express-validator');

const { AppError } = require('../utils/AppError');
const { generarCodigo, limpiarUrlsFotos } = require('../utils/helpers');
const { notificarTecnicos, notificarUsuario, notificarTecnico, actualizarAvisosDeTrabajo } = require('../services/notificacionService');
const { calcularDistanciaKm } = require('../utils/geo');
const { ocultarDatosCliente } = require('../utils/direccion');
const { TRABAJOS_SEC, RUBROS_SEC, secVigente } = require('../utils/sec');
const { validarPedido } = require('../utils/catalogo');
const { crearTicketAjusteTarifa } = require('../services/ticketingProvider');
const { avisarSoporteAjuste } = require('../services/ajustesService');
const { tarjetaDe, devolver, prepararPagoAdicional, cobrarConTarjeta } = require('../services/cobrosService');
const { evaluarCancelacion, horaLlegada, noLlegoDesde, retiroPorAusenciaDesde, cargoCliente, KM_EN_LA_PUERTA, AVISO_ACEPTAR_REEMBOLSO, AVISO_DEVUELTO_TARJETA } = require('../utils/cancelacion');
const { solicitudesVetadas, tecnicosQueCancelaron } = require('../utils/vetos');
const { tecnicosOcupados } = require('../utils/ocupado');
const { tecnicosSuspendidos, fallasVigentes, consecuenciaTexto } = require('../utils/sanciones');
const { aplicarEscala } = require('../services/sancionesService');
const { pagarAntesDe, ofertaVencida } = require('../utils/plazos');
const { contieneContacto, AVISO_CONTACTO } = require('../utils/contacto');
const { chatAbierto, AVISO_CHAT_CERRADO } = require('../utils/chat');



// ─────────────────────────────────────────────
// Crear solicitud (cliente)
// ─────────────────────────────────────────────
exports.crear = async (req, res, next) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(422).json({ errors: errors.array() });

    const {
      trabajo, descripcion, urgencia,
      moBase, matEstimado, totalEstimado,
      latitud, longitud, direccion, comuna,
      agendado, fechaAgendada, bloqueHorario,
      fotosProblema,
    } = req.body;

    // El trabajo, el rubro y los precios salen del catálogo del servidor: lo que mande la
    // app solo se revisa contra él (el rubro que mande no cuenta, así no se esquiva el SEC)
    const pedido = validarPedido({ trabajo, urgencia, agendado, moBase, matEstimado, totalEstimado });
    const rubro = await prisma.rubro.findUnique({ where: { nombre: pedido.rubro } });
    if (!rubro) throw new AppError('Rubro no encontrado', 404);
    // La descripción la ven los técnicos antes de que se pague
    if (contieneContacto(descripcion)) throw new AppError(AVISO_CONTACTO, 422);

    // Crear la solicitud
    const solicitud = await prisma.solicitud.create({
      data: {
        codigo: generarCodigo(),
        usuarioId: req.user.id,
        rubroId: rubro.id,
        trabajo: pedido.trabajo,
        descripcion,
        urgencia: pedido.urgencia,
        moBase: pedido.moBase,
        matEstimado: pedido.matEstimado,
        totalEstimado: pedido.totalEstimado,
        latitud: latitud ? parseFloat(latitud) : null,
        longitud: longitud ? parseFloat(longitud) : null,
        direccion,
        comuna,
        agendado: agendado || false,
        fechaAgendada: fechaAgendada ? new Date(fechaAgendada) : null,
        bloqueHorario,
        fotosProblema: limpiarUrlsFotos(fotosProblema),
      },
      include: {
        usuario: { select: { nombre: true, telefono: true } },
        rubro: true,
      },
    });

    // Notificar a técnicos disponibles via Socket.io y push
    await notificarTecnicos(req.io, solicitud);

    res.status(201).json({
      message: 'Solicitud creada. Buscando técnicos en tu zona...',
      solicitud,
    });
  } catch (err) {
    next(err);
  }
};

// ─────────────────────────────────────────────
// Mis solicitudes (cliente)
// ─────────────────────────────────────────────
exports.misSolicitudes = async (req, res, next) => {
  try {
    const { estado, page = 1, limit = 10 } = req.query;
    const skip = (parseInt(page) - 1) * parseInt(limit);

    const where = { usuarioId: req.user.id };
    if (estado) where.estado = estado;

    const [solicitudes, total] = await Promise.all([
      prisma.solicitud.findMany({
        where,
        skip,
        take: parseInt(limit),
        orderBy: { createdAt: 'desc' },
        include: {
          rubro: true,
          tecnico: { select: { nombre: true, avatarUrl: true, ratingPromedio: true } },
          // escrowAt: la app ofrece pagar el adicional aceptado que quedó sin pagar
          pagos: { select: { estado: true, monto: true, tipo: true, escrowAt: true, reembolsoEstado: true, reembolsoMonto: true } },
        },
      }),
      prisma.solicitud.count({ where }),
    ]);

    res.json({ solicitudes, total, page: parseInt(page), limit: parseInt(limit) });
  } catch (err) {
    next(err);
  }
};

// ─────────────────────────────────────────────
// Trabajos disponibles (técnico)
// Filtra por rubro del técnico y distancia GPS
// ─────────────────────────────────────────────
exports.disponibles = async (req, res, next) => {
  try {
    const tecnico = await prisma.tecnico.findUnique({
      where: { id: req.user.id },
      include: { rubros: true },
    });
    if (!tecnico) throw new AppError('Técnico no encontrado', 404);

    // Suspendido (o por inhabilitarse) no puede postular: no se le ofrecen trabajos
    const suspendidos = await tecnicosSuspendidos([req.user.id]);
    if (suspendidos.has(req.user.id)) return res.json({ solicitudes: [], suspendidoHasta: suspendidos.get(req.user.id) });

    const rubroIds = tecnico.rubros.map(r => r.rubroId);
    const { lat, lng, radio = 15 } = req.query; // radio en km

    const vetadas = await solicitudesVetadas(req.user.id);
    // Con un trabajo inmediato asignado solo se le ofrecen agendados
    const ocupado = (await tecnicosOcupados([req.user.id])).has(req.user.id);
    const solicitudes = await prisma.solicitud.findMany({
      where: {
        ...(ocupado && { agendado: true }),
        // Quien canceló un trabajo no vuelve a ver la copia que se publicó de nuevo
        id: { notIn: vetadas },
        estado: { in: ['PENDIENTE', 'CON_POSTULANTES'] },
        rubroId: { in: rubroIds },
        // Con SEC vigente (aprobada y sin vencer) ve todos; si no, se excluyen los trabajos
        // SEC y todo lo del rubro que la exige (ver requiereSec en utils/sec.js)
        ...(!secVigente(tecnico) && {
          trabajo: { notIn: getTrabajosSEC() },
          rubro: { nombre: { notIn: RUBROS_SEC } },
        }),
      },
      orderBy: [
        { urgencia: 'desc' },
        { createdAt: 'asc' },
      ],
      include: {
        rubro: true,
        usuario: { select: { nombre: true } },
        postulaciones: { where: { tecnicoId: req.user.id } },
        _count: { select: { postulaciones: true } },
      },
    });

    // Filtrar por distancia si el técnico manda su GPS
    let resultado = solicitudes;
    if (lat && lng) {
      resultado = solicitudes.filter(s => {
        if (!s.latitud || !s.longitud) return true; // Incluir las sin GPS
        const dist = calcularDistanciaKm(
          parseFloat(lat), parseFloat(lng),
          s.latitud, s.longitud
        );
        return dist <= parseInt(radio);
      });
    }

    // La distancia se calcula aquí con las coordenadas exactas (GPS enviado o
    // última ubicación guardada del técnico); al técnico solo le llegan la
    // dirección por rango y coordenadas aproximadas hasta que el cliente pague.
    const oLat = lat && lng ? parseFloat(lat) : tecnico.latitud;
    const oLng = lat && lng ? parseFloat(lng) : tecnico.longitud;
    resultado = resultado.map(s => ({
      ...ocultarDatosCliente(s),
      distanciaKm: (oLat != null && oLng != null && s.latitud && s.longitud)
        ? calcularDistanciaKm(oLat, oLng, s.latitud, s.longitud)
        : null,
      // Con la oferta vencida lo vuelve a ver, para ofrecer otra hora
      yaPostulado: s.postulaciones.some(p => !ofertaVencida(p, s.agendado)),
    }));

    res.json({ solicitudes: resultado });
  } catch (err) {
    next(err);
  }
};

// ─────────────────────────────────────────────
// Historial del chat de un trabajo (solo cliente y técnico del trabajo)
// ─────────────────────────────────────────────
exports.chatHistorial = async (req, res, next) => {
  try {
    const s = await prisma.solicitud.findUnique({
      where: { id: req.params.id },
      select: { usuarioId: true, tecnicoId: true, estado: true, pagos: { select: { escrowAt: true } } },
    });
    if (!s) throw new AppError('Solicitud no encontrada', 404);
    const participa = (req.user.rol === 'usuario' && s.usuarioId === req.user.id)
                   || (req.user.rol === 'tecnico' && s.tecnicoId === req.user.id);
    if (!participa) throw new AppError('Sin acceso', 403);

    const mensajes = await prisma.mensajeChat.findMany({
      where: { solicitudId: req.params.id },
      orderBy: { createdAt: 'asc' },
      take: 300,
      select: { id: true, autorRol: true, texto: true, createdAt: true },
    });
    res.json({
      // `aviso` solo cuando todavía no se puede escribir
      habilitado: chatAbierto(s),
      aviso: chatAbierto(s) ? null : AVISO_CHAT_CERRADO,
      mensajes: mensajes.map(m => ({ id: m.id, autorRol: m.autorRol, texto: m.texto, creadoAt: m.createdAt })),
    });
  } catch (err) { next(err); }
};

// ─────────────────────────────────────────────
// Mis trabajos (técnico): los asignados que aún no termina — agendados,
// por iniciar (pagados o esperando pago) y en curso. Permite tener trabajos
// agendados pendientes y a la vez tomar trabajos urgentes.
// ─────────────────────────────────────────────
exports.misTrabajos = async (req, res, next) => {
  try {
    const solicitudes = await prisma.solicitud.findMany({
      where: {
        tecnicoId: req.user.id,
        estado: { in: ['CONFIRMADO', 'EN_CAMINO', 'EN_TRABAJO'] },
      },
      orderBy: [{ fechaAgendada: 'asc' }, { createdAt: 'asc' }],
      include: {
        rubro: true,
        usuario: { select: { nombre: true } },
        pagos: { select: { tipo: true, estado: true, escrowAt: true } },
      },
    });

    // Igual que en obtener(): la dirección exacta solo si el pago ya entró
    // (escrowAt se fija al confirmarse el pago).
    const trabajos = solicitudes.map(s => {
      const pagado = s.pagos.some(p => p.escrowAt);
      return { ...(pagado ? s : ocultarDatosCliente(s)), pagado, pagarAntesDe: pagarAntesDe(s) };
    });

    res.json({ trabajos });
  } catch (err) {
    next(err);
  }
};

// ─────────────────────────────────────────────
// Obtener una solicitud por ID
// ─────────────────────────────────────────────
exports.obtener = async (req, res, next) => {
  try {
    const solicitud = await prisma.solicitud.findUnique({
      where: { id: req.params.id },
      include: {
        usuario: { select: { nombre: true, avatarUrl: true } },
        tecnico: {
          select: {
            nombre: true, avatarUrl: true,
            ratingPromedio: true, totalRatings: true, trabajosCompletados: true,
            secVerificado: true, plan: true,
          },
        },
        rubro: true,
        postulaciones: {
          include: {
            tecnico: {
              select: {
                id: true, nombre: true, avatarUrl: true,
                ratingPromedio: true, totalRatings: true, trabajosCompletados: true,
                secVerificado: true, plan: true, latitud: true, longitud: true,
              },
            },
          },
        },
        pagos: true,
        rating: true,
      },
    });

    if (!solicitud) throw new AppError('Solicitud no encontrada', 404);

    // Auto-aprobación de materiales: si pasaron 10 min desde que el técnico
    // inició el trabajo y el cliente no confirmó ni reportó un faltante,
    // se marca como confirmado (sin necesitar un job/cron aparte).
    const ESTADOS_POST_MATERIALES = ['EN_TRABAJO', 'ESPERANDO_CONF', 'COMPLETADO'];
    if (
      ESTADOS_POST_MATERIALES.includes(solicitud.estado) &&
      !solicitud.materialesConfirmados &&
      !solicitud.reporteFaltante &&
      solicitud.trabajoInicioAt &&
      (Date.now() - new Date(solicitud.trabajoInicioAt).getTime()) > 10 * 60 * 1000
    ) {
      await prisma.solicitud.update({
        where: { id: solicitud.id },
        data: { materialesConfirmados: true },
      });
      solicitud.materialesConfirmados = true;
    }

    // Verificar que pertenece al usuario/técnico que consulta
    const { id, rol } = req.user;
    const esCliente = rol === 'usuario' && solicitud.usuarioId === id;
    const esTecnico = rol === 'tecnico' && solicitud.tecnicoId === id;
    const esPostulante = rol === 'tecnico' && solicitud.postulaciones.some(p => p.tecnicoId === id);

    if (!esCliente && !esTecnico && !esPostulante) {
      throw new AppError('Sin acceso a esta solicitud', 403);
    }

    // Hora de llegada del técnico elegido, y desde cuándo el cliente puede
    // cancelar sin costo porque no llegó
    if (esCliente || esTecnico) solicitud.llegadaComprometidaAt = horaLlegada(solicitud);
    if (esCliente) solicitud.noLlegoDesde = noLlegoDesde(solicitud);
    if (esCliente || esTecnico) solicitud.retiroPorAusenciaDesde = retiroPorAusenciaDesde(solicitud);
    if (esCliente) solicitud.pagarAntesDe = pagarAntesDe(solicitud);
    if (esCliente) solicitud.cargoVisitaCliente = cargoCliente(solicitud.pagos);

    // Referencias del procesador de pago: el técnico no las usa (confirmarPago ya
    // filtra la respuesta de Flow y no guarda datos de quien pagó). El token de la
    // devolución no sale a ninguna app, y lo devuelto al cliente no es del técnico.
    // Quién registró la transferencia y su referencia son datos del panel de soporte
    solicitud.pagos = solicitud.pagos.map(({ reembolsoToken, transferidoPorId, transferidoPorNombre, transferenciaRef, ...p }) => p);
    if (rol === 'tecnico') {
      solicitud.pagos = solicitud.pagos.map(({ proveedorData, proveedorId, reembolsoEstado, reembolsoMonto, ...p }) => p);
    }

    // El técnico recibe la dirección exacta del cliente solo si
    // está asignado y el pago ya entró (escrowAt se fija al confirmarse el pago).
    if (rol === 'tecnico') {
      // En una solicitud cancelada el técnico deja de ver la dirección y el teléfono
      const pagado = solicitud.estado !== 'CANCELADO' && solicitud.pagos.some(p => p.escrowAt);
      if (!(esTecnico && pagado)) {
        return res.json({ solicitud: ocultarDatosCliente(solicitud) });
      }
    }

    res.json({ solicitud });
  } catch (err) {
    next(err);
  }
};

// ─────────────────────────────────────────────
// Cliente elige técnico
// ─────────────────────────────────────────────
exports.elegirTecnico = async (req, res, next) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(422).json({ errors: errors.array() });

    const { tecnicoId } = req.body;
    const solicitud = await getSolicitudPropia(req.params.id, req.user.id, 'usuario');

    if (!['PENDIENTE', 'CON_POSTULANTES'].includes(solicitud.estado)) {
      throw new AppError('Esta solicitud ya no acepta cambios', 409);
    }

    // Verificar que el técnico postuló
    const postulacion = await prisma.postulacion.findUnique({
      where: { solicitudId_tecnicoId: { solicitudId: solicitud.id, tecnicoId } },
    });
    if (!postulacion) throw new AppError('Este técnico no se postuló', 400);

    if (ofertaVencida(postulacion, solicitud.agendado)) {
      throw new AppError('La oferta de este técnico venció: ya pasó la hora a la que podía llegar. Elige a otro.', 409);
    }

    if ((await tecnicosSuspendidos([tecnicoId])).has(tecnicoId)) {
      throw new AppError('Ese técnico ya no está disponible. Elige a otro.', 409);
    }
    // Se revisa y se guarda con el pedido y el técnico bloqueados: dos clientes que eligen a la
    // vez al mismo técnico pasan de a uno, y un pedido recién cancelado o ya asignado no cambia
    const actualizada = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "solicitudes" WHERE "id" = ${solicitud.id} FOR NO KEY UPDATE`;
      await tx.$queryRaw`SELECT "id" FROM "tecnicos" WHERE "id" = ${tecnicoId} FOR NO KEY UPDATE`;

      const vigente = await tx.solicitud.findUnique({ where: { id: solicitud.id }, select: { estado: true } });
      if (!['PENDIENTE', 'CON_POSTULANTES'].includes(vigente?.estado)) {
        throw new AppError('Esta solicitud ya no acepta cambios', 409);
      }
      // Soporte pudo inhabilitarlo después de que el cliente abrió la lista
      const cuenta = await tx.tecnico.findUnique({ where: { id: tecnicoId }, select: { activo: true, inhabilitadoAt: true } });
      if (!cuenta?.activo || cuenta.inhabilitadoAt) throw new AppError('Ese técnico ya no está disponible. Elige a otro.', 409);
      // Pudo tomar otro trabajo inmediato después de postular a este
      if (!solicitud.agendado && (await tecnicosOcupados([tecnicoId], tx)).has(tecnicoId)) {
        throw new AppError('Ese técnico acaba de tomar otro trabajo. Elige a otro.', 409);
      }

      return tx.solicitud.update({
        where: { id: solicitud.id },
        data: {
          tecnicoId,
          estado: 'CONFIRMADO',
          elegidoAt: new Date(), // desde aquí corre el plazo para pagar
          postulaciones: {
            updateMany: {
              where: { tecnicoId },
              data: { estado: 'aceptada' },
            },
          },
        },
        include: {
          tecnico: { select: { nombre: true } },
          usuario: { select: { nombre: true } },
        },
      });
    });

    // Notificar al técnico elegido en tiempo real
    await notificarTecnico(req.io, tecnicoId, {
      tipo: 'trabajo_confirmado',
      titulo: '¡Te eligieron!',
      cuerpo: `${actualizada.usuario.nombre} te seleccionó para "${solicitud.trabajo}"`,
      solicitudId: solicitud.id,
    });
    await actualizarAvisosDeTrabajo(solicitud.id); // ya no está disponible para los demás

    res.json({ message: 'Técnico asignado', solicitud: actualizada });
  } catch (err) {
    next(err);
  }
};

// ─────────────────────────────────────────────
// Técnico: en camino
// ─────────────────────────────────────────────
exports.enCamino = async (req, res, next) => {
  try {
    const solicitud = await getSolicitudTecnico(req.params.id, req.user.id);
    if (solicitud.estado !== 'CONFIRMADO') throw new AppError('Estado inválido para esta acción', 409);

    // El técnico sale recién con el pago en escrow (la app ya lo respeta; esto
    // evita que alguien lo salte llamando directo a la API).
    const pagado = await prisma.pago.findFirst({
      where: { solicitudId: solicitud.id, tipo: 'inicial', escrowAt: { not: null } },
      select: { id: true },
    });
    if (!pagado) throw new AppError('El cliente aún no paga este trabajo', 409);

    const actualizada = await prisma.solicitud.update({
      where: { id: solicitud.id },
      data: { estado: 'EN_CAMINO', tecnicoEnCaminoAt: new Date() },
      include: { usuario: { select: { nombre: true } } },
    });

    await notificarUsuario(req.io, solicitud.usuarioId, {
      tipo: 'tecnico_en_camino',
      titulo: 'Técnico en camino 🚗',
      cuerpo: 'Tu técnico está en camino. Puedes seguir su ubicación en tiempo real.',
      solicitudId: solicitud.id,
    });

    res.json({ message: 'Estado actualizado', solicitud: actualizada });
  } catch (err) {
    next(err);
  }
};

// ─────────────────────────────────────────────
// Técnico: llegó y no hay nadie. Queda la hora del aviso; pasada la espera
// puede retirarse y recibe el cargo de visita (utils/cancelacion.js)
// ─────────────────────────────────────────────

exports.clienteAusente = async (req, res, next) => {
  try {
    const solicitud = await getSolicitudTecnico(req.params.id, req.user.id);
    if (solicitud.estado !== 'EN_CAMINO') {
      throw new AppError(solicitud.estado === 'CONFIRMADO' ? 'Primero toca «Voy en camino»' : 'Estado inválido', 409);
    }

    // Se cobra al cliente: tiene que estar en el domicilio
    const lat = Number(req.body?.lat), lng = Number(req.body?.lng);
    if (!req.body?.lat || !req.body?.lng || !Number.isFinite(lat) || !Number.isFinite(lng)) {
      throw new AppError('Activa la ubicación: se usa para confirmar que estás en el domicilio', 422);
    }
    if (solicitud.latitud && solicitud.longitud) {
      const km = calcularDistanciaKm(lat, lng, solicitud.latitud, solicitud.longitud);
      if (km > KM_EN_LA_PUERTA) {
        throw new AppError(`Tu ubicación está a ${km} km del domicilio. Avisa desde la puerta; si ya estás ahí, escribe a soporte.`, 422);
      }
    }

    // El "where" evita que un doble toque reinicie la espera o avise dos veces
    const avisado = await prisma.solicitud.updateMany({
      where: { id: solicitud.id, estado: 'EN_CAMINO', clienteAusenteAt: null },
      data: { clienteAusenteAt: new Date() },
    });
    const actual = await prisma.solicitud.findUnique({ where: { id: solicitud.id }, include: { pagos: true, postulaciones: true } });
    if (avisado.count) {
      await notificarUsuario(req.io, solicitud.usuarioId, {
        tipo: 'cliente_ausente',
        titulo: 'Tu técnico está en la puerta 🚪',
        cuerpo: `No encuentra a nadie. Recíbelo: si no apareces en 15 minutos puede retirarse y se cobra el cargo de visita de $${cargoCliente(actual.pagos).toLocaleString('es-CL')}.`,
        solicitudId: solicitud.id,
      });
    }

    res.json({ retiroPorAusenciaDesde: retiroPorAusenciaDesde(actual) });
  } catch (err) {
    next(err);
  }
};

// ─────────────────────────────────────────────
// Técnico: inicio de trabajo
// ─────────────────────────────────────────────
exports.inicioTrabajo = async (req, res, next) => {
  try {
    const solicitud = await getSolicitudTecnico(req.params.id, req.user.id);
    if (solicitud.estado !== 'EN_CAMINO') throw new AppError('Estado inválido', 409);

    // Foto de los materiales que trajo el técnico: se guarda en fotosTrabajo y
    // va en el aviso, para que el cliente la vea en su teléfono y los verifique.
    // (Antes no se enviaba: solo quedaba en el teléfono del técnico.)
    const [fotoMateriales] = limpiarUrlsFotos([req.body?.fotoMateriales], 1);

    const actualizada = await prisma.solicitud.update({
      where: { id: solicitud.id },
      data: {
        estado: 'EN_TRABAJO',
        trabajoInicioAt: new Date(),
        ...(fotoMateriales ? { fotosTrabajo: { push: fotoMateriales } } : {}),
      },
    });

    await notificarUsuario(req.io, solicitud.usuarioId, {
      tipo: 'trabajo_iniciado',
      titulo: 'Trabajo iniciado 🔧',
      cuerpo: `El técnico comenzó con "${solicitud.trabajo}"`,
      solicitudId: solicitud.id,
      fotoMateriales: fotoMateriales || null,
    });

    res.json({ message: 'Trabajo iniciado', solicitud: actualizada });
  } catch (err) {
    next(err);
  }
};

// ─────────────────────────────────────────────
// Técnico: trabajo terminado (pide confirmación al cliente)
// ─────────────────────────────────────────────
exports.trabajoTerminado = async (req, res, next) => {
  try {
    const solicitud = await getSolicitudTecnico(req.params.id, req.user.id);
    if (solicitud.estado !== 'EN_TRABAJO') throw new AppError('Estado inválido', 409);

    const { fotosCierre } = req.body;
    // Un ajuste sin resolver queda sin efecto al terminar: se paga lo acordado
    const ajusteSinResolver = ['pendiente_revision', 'pendiente'].includes(solicitud.modTarifaEstado);

    const actualizada = await prisma.solicitud.update({
      where: { id: solicitud.id },
      data: {
        estado: 'ESPERANDO_CONF',
        trabajoFinAt: new Date(),
        fotosCierre: limpiarUrlsFotos(fotosCierre),
        ...(ajusteSinResolver ? { modTarifaEstado: 'anulada', moModificada: null, totalFinal: null } : {}),
      },
    });

    await notificarUsuario(req.io, solicitud.usuarioId, {
      tipo: 'confirmar_trabajo',
      titulo: '¿Quedó bien? ✅',
      cuerpo: 'El técnico dice que terminó. Confirma o reporta un problema: en 48 horas el pago se libera al técnico.',
      solicitudId: solicitud.id,
    });

    res.json({ message: 'Esperando confirmación del cliente', solicitud: actualizada });
  } catch (err) {
    next(err);
  }
};

// ─────────────────────────────────────────────
// Técnico: guardar fotos de cierre (subidas después de trabajo-terminado)
// ─────────────────────────────────────────────
exports.actualizarFotosCierre = async (req, res, next) => {
  try {
    const { fotosCierre } = req.body;
    const solicitud = await getSolicitudTecnico(req.params.id, req.user.id);

    const actualizada = await prisma.solicitud.update({
      where: { id: solicitud.id },
      data: { fotosCierre: limpiarUrlsFotos(fotosCierre) },
    });

    res.json({ message: 'Fotos de cierre guardadas', solicitud: actualizada });
  } catch (err) {
    next(err);
  }
};

// ─────────────────────────────────────────────
// Cliente: confirmar trabajo completado
// ─────────────────────────────────────────────
exports.confirmarTrabajo = async (req, res, next) => {
  try {
    const solicitud = await getSolicitudPropia(req.params.id, req.user.id, 'usuario');
    if (solicitud.estado !== 'ESPERANDO_CONF') throw new AppError('Estado inválido', 409);

    const actualizada = await prisma.solicitud.update({
      where: { id: solicitud.id },
      data: { estado: 'COMPLETADO', clienteConfirmoAt: new Date() },
    });

    // El pago lo libera liberarPagosService cuando vence el plazo
    req.io.emit(`pago:liberar:${solicitud.id}`);

    await notificarTecnico(req.io, solicitud.tecnicoId, {
      tipo: 'trabajo_completado',
      titulo: 'Trabajo confirmado 🎉',
      cuerpo: 'El cliente confirmó el trabajo. Tu pago será transferido.',
      solicitudId: solicitud.id,
    });

    res.json({ message: 'Trabajo confirmado. Pago en proceso.', solicitud: actualizada });
  } catch (err) {
    next(err);
  }
};

// ─────────────────────────────────────────────
// Cliente abre una disputa (trabajo mal ejecutado) — en
// cualquier momento mientras el pago siga retenido en escrow:
// desde que el técnico marca el trabajo como terminado
// (ESPERANDO_CONF) hasta que el pago se libera, 48 hrs
// después de terminado (aunque ya lo haya confirmado).
// ─────────────────────────────────────────────
exports.abrirDisputa = async (req, res, next) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(422).json({ errors: errors.array() });

    const { motivo, fotos } = req.body;
    const solicitud = await getSolicitudPropia(req.params.id, req.user.id, 'usuario');

    if (!['ESPERANDO_CONF', 'COMPLETADO'].includes(solicitud.estado)) {
      throw new AppError('Solo puedes reportar un problema mientras el pago está retenido', 409);
    }
    if (solicitud.disputaEstado === 'abierta') {
      throw new AppError('Ya existe una disputa abierta para esta solicitud', 409);
    }

    const pago = await prisma.pago.findFirst({ where: { solicitudId: solicitud.id, tipo: 'inicial' } });
    if (!pago || pago.estado !== 'EN_ESCROW') {
      throw new AppError('El pago de esta solicitud ya no está retenido en escrow', 409);
    }

    await prisma.solicitud.update({
      where: { id: solicitud.id },
      data: {
        estado: 'DISPUTADO',
        disputaMotivo: motivo,
        disputaFotos: fotos || [],
        disputaEstado: 'abierta',
        disputaAbiertaAt: new Date(),
      },
    });

    const actualizada = await asignarDisputaAutomaticamente(solicitud.id);

    await notificarTecnico(req.io, solicitud.tecnicoId, {
      tipo: 'disputa_abierta',
      titulo: 'El cliente reportó un problema ⚠️',
      cuerpo: 'FixYa está revisando el caso. Puedes dar tu versión de los hechos.',
      solicitudId: solicitud.id,
    });

    res.json({ message: 'Disputa abierta. FixYa revisará el caso.', solicitud: actualizada });
  } catch (err) { next(err); }
};

// ─────────────────────────────────────────────
// Técnico responde a una disputa abierta en su contra —
// opcional, pero queda registrado para que soporte lo vea
// antes de decidir.
// ─────────────────────────────────────────────
exports.responderDisputaTecnico = async (req, res, next) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(422).json({ errors: errors.array() });

    const { respuesta, fotos } = req.body;
    const solicitud = await getSolicitudTecnico(req.params.id, req.user.id);

    if (solicitud.disputaEstado !== 'abierta') {
      throw new AppError('No hay una disputa abierta para esta solicitud', 409);
    }

    const actualizada = await prisma.solicitud.update({
      where: { id: solicitud.id },
      data: {
        disputaRespuestaTecnico: respuesta,
        disputaFotosTecnico: fotos || [],
      },
    });

    res.json({ message: 'Respuesta enviada a FixYa', solicitud: actualizada });
  } catch (err) { next(err); }
};

// ─────────────────────────────────────────────
// Lógica compartida: aplicar la resolución de soporte sobre
// una disputa abierta.
// En un reembolso parcial el técnico se queda con el saldo
// (total - devuelto - comisión FixYa): queda como un pago
// 'saldo_reclamo' LIBERADO, que soporte transfiere como los demás.
// ─────────────────────────────────────────────
async function aplicarResolucionDisputa(io, solicitudId, resolucion, montoReembolso, decididoPor) {
  if (!['liberar', 'reembolso_total', 'reembolso_parcial'].includes(resolucion)) {
    throw new AppError('resolucion inválida', 422);
  }

  const solicitud = await prisma.solicitud.findUnique({ where: { id: solicitudId }, include: { usuario: true } });
  if (!solicitud) throw new AppError('Solicitud no encontrada', 404);
  if (solicitud.disputaEstado !== 'abierta') throw new AppError('No hay una disputa abierta', 409);

  // El reclamo es por el trabajo: se resuelven juntos el pago inicial y el
  // adicional, los que sigan retenidos (el inicial primero)
  const pagos = (await prisma.pago.findMany({
    where: { solicitudId, tipo: { in: ['inicial', 'adicional'] }, estado: 'EN_ESCROW' },
  })).sort((a, b) => (a.tipo === 'inicial' ? -1 : b.tipo === 'inicial' ? 1 : 0));
  if (!pagos.length) throw new AppError('El pago ya no está en escrow', 409);
  const retenido = pagos.reduce((suma, p) => suma + p.monto, 0);

  const auditoria = {
    disputaEstado: 'resuelta',
    disputaResolucion: resolucion,
    disputaDecididoPorId: decididoPor.id,
    disputaDecididoPorNombre: decididoPor.nombre,
    disputaDecididoAt: new Date(),
  };

  if (resolucion === 'liberar') {
    for (const pago of pagos) {
      await prisma.pago.update({ where: { id: pago.id }, data: { estado: 'LIBERADO', liberadoAt: new Date() } });
    }
    await prisma.tecnico.update({ where: { id: solicitud.tecnicoId }, data: { trabajosCompletados: { increment: 1 } } });

    const actualizada = await prisma.solicitud.update({
      where: { id: solicitud.id },
      data: { estado: 'COMPLETADO', clienteConfirmoAt: solicitud.clienteConfirmoAt || new Date(), ...auditoria },
    });

    await notificarTecnico(io, solicitud.tecnicoId, {
      tipo: 'disputa_resuelta',
      titulo: 'Disputa resuelta a tu favor ✅',
      cuerpo: 'FixYa revisó el caso y tu pago fue liberado.',
      solicitudId: solicitud.id,
    });
    await notificarUsuario(io, solicitud.usuarioId, {
      tipo: 'disputa_resuelta',
      titulo: 'Disputa resuelta',
      cuerpo: 'FixYa revisó tu reporte. El pago fue liberado al técnico.',
      solicitudId: solicitud.id,
    });

    return { message: 'Disputa resuelta — pago liberado al técnico', solicitud: actualizada };
  }

  // reembolso_total | reembolso_parcial
  const monto = resolucion === 'reembolso_total' ? retenido : montoReembolso;
  if (!monto || monto <= 0 || monto > retenido) {
    throw new AppError('Monto de reembolso inválido', 422);
  }

  // Si falla una devolución posterior, el reclamo sigue abierto: así lo que
  // queda retenido no se libera solo y soporte puede volver a resolverlo
  let falta = monto;
  let porAceptar = false;
  for (const pago of pagos) {
    const parte = Math.min(falta, pago.monto);
    let campos = {};
    if (parte > 0) {
      const r = await devolver(pago, { amount: parte, receiverEmail: solicitud.usuario.email })
        .catch(e => ({ ok: false, data: { message: e.message } }));
      if (!r.ok) {
        console.error('[disputa] Flow rechazó el reembolso', pago.id, r.data);
        throw new AppError(falta === monto
          ? 'Error al procesar el reembolso con Flow'
          : `Se devolvieron $${Math.round(monto - falta).toLocaleString('es-CL')}, pero falló el resto. El reclamo sigue abierto: vuelve a resolverlo.`, 502);
      }
      campos = r.campos;
      if (!r.automatico) porAceptar = true;
      falta -= parte;
    }
    // Los pagos originales quedan devueltos; el saldo del técnico va en un pago aparte
    await prisma.pago.update({ where: { id: pago.id }, data: { estado: 'REEMBOLSADO', ...campos } });
  }

  // FixYa conserva su comisión completa; si lo que queda no alcanza, el técnico no recibe nada
  const queda = Math.round(retenido - monto);
  const comision = Math.min(queda, Math.round(pagos.reduce((suma, p) => suma + (p.comisionMonto || 0), 0)));
  const saldoTecnico = queda - comision;
  if (saldoTecnico > 0) {
    await prisma.pago.create({
      data: {
        solicitudId: solicitud.id,
        tecnicoId: solicitud.tecnicoId,
        monto: queda,
        comisionPct: pagos[0].comisionPct,
        comisionMonto: comision,
        montoTecnico: saldoTecnico,
        metodo: 'flow',
        tipo: 'saldo_reclamo',
        estado: 'LIBERADO',
        liberadoAt: new Date(),
      },
    });
  }

  const actualizada = await prisma.solicitud.update({
    where: { id: solicitud.id },
    data: { estado: 'COMPLETADO', disputaReembolsoMonto: monto, ...auditoria },
  });

  await notificarUsuario(io, solicitud.usuarioId, {
    tipo: 'disputa_resuelta',
    titulo: 'Disputa resuelta — devolución en proceso 💰',
    cuerpo: `Devolución de $${Math.round(monto).toLocaleString('es-CL')} en proceso. ${porAceptar ? AVISO_ACEPTAR_REEMBOLSO : AVISO_DEVUELTO_TARJETA}`,
    solicitudId: solicitud.id,
  });
  // Al técnico no se le muestra cuánto pagó ni cuánto recibe de vuelta el cliente
  await notificarTecnico(io, solicitud.tecnicoId, saldoTecnico > 0 ? {
    tipo: 'disputa_resuelta',
    titulo: 'Disputa resuelta',
    cuerpo: `FixYa revisó el caso y devolvió parte del pago al cliente. Tu saldo de $${saldoTecnico.toLocaleString('es-CL')} quedó liberado. Te lo transferiremos a tu cuenta registrada.`,
    solicitudId: solicitud.id,
  } : {
    tipo: 'disputa_resuelta',
    titulo: 'Disputa resuelta a favor del cliente',
    cuerpo: 'FixYa revisó el caso y se reembolsó al cliente. No recibirás el pago de este trabajo.',
    solicitudId: solicitud.id,
  });

  return { message: 'Disputa resuelta — reembolso procesado', solicitud: actualizada };
}

exports.aplicarResolucionDisputa = aplicarResolucionDisputa;

// ─────────────────────────────────────────────
// Auto-asignación de casos de ajuste de tarifa: al agente de
// soporte activo con menos casos pendiente_revision en este
// momento (empate → cuenta creada primero, para ser determinista).
// ─────────────────────────────────────────────
async function asignarCasoAutomaticamente(solicitudId) {
  const cuentas = await prisma.soporte.findMany({ where: { activo: true }, orderBy: { createdAt: 'asc' } });
  if (!cuentas.length) return null;

  const conteos = await Promise.all(cuentas.map(c =>
    prisma.solicitud.count({ where: { asignadoAId: c.id, modTarifaEstado: 'pendiente_revision' } })
  ));

  let elegido = cuentas[0];
  let menorConteo = conteos[0];
  for (let i = 1; i < cuentas.length; i++) {
    if (conteos[i] < menorConteo) { elegido = cuentas[i]; menorConteo = conteos[i]; }
  }

  return prisma.solicitud.update({
    where: { id: solicitudId },
    data: { asignadoAId: elegido.id, asignadoANombre: elegido.nombre, asignadoAt: new Date() },
  });
}

// ─────────────────────────────────────────────
// Misma idea que asignarCasoAutomaticamente, pero para
// disputas de trabajo mal ejecutado (campos disputaAsignadoA*).
// ─────────────────────────────────────────────
async function asignarDisputaAutomaticamente(solicitudId) {
  const cuentas = await prisma.soporte.findMany({ where: { activo: true }, orderBy: { createdAt: 'asc' } });
  if (!cuentas.length) return null;

  const conteos = await Promise.all(cuentas.map(c =>
    prisma.solicitud.count({ where: { disputaAsignadoAId: c.id, disputaEstado: 'abierta' } })
  ));

  let elegido = cuentas[0];
  let menorConteo = conteos[0];
  for (let i = 1; i < cuentas.length; i++) {
    if (conteos[i] < menorConteo) { elegido = cuentas[i]; menorConteo = conteos[i]; }
  }

  return prisma.solicitud.update({
    where: { id: solicitudId },
    data: { disputaAsignadoAId: elegido.id, disputaAsignadoANombre: elegido.nombre, disputaAsignadoAt: new Date() },
  });
}

// ─────────────────────────────────────────────
// Técnico solicita modificación de tarifa
// ─────────────────────────────────────────────
exports.solicitarModTarifa = async (req, res, next) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(422).json({ errors: errors.array() });

    const { fotoDificultad, valorBoleta } = req.body;
    let { moModificada, motivoModTarifa } = req.body;
    const solicitud = await getSolicitudTecnico(req.params.id, req.user.id);
    // El motivo lo lee el cliente
    if (contieneContacto(motivoModTarifa)) throw new AppError(AVISO_CONTACTO, 422);

    // Repuesto de mayor valor (2026-12-22): el precio ya incluye los materiales, así que
    // con la boleta se cobra solo la diferencia. La cuenta la hace el servidor para que el
    // cobro cuadre con las cifras que ve el cliente
    const esRepuesto = /^Repuesto de mayor valor/i.test(motivoModTarifa);
    if (valorBoleta !== undefined) {
      const incluido = Math.round(solicitud.matEstimado || 0);
      const boleta = Math.round(Number(valorBoleta));
      const clp = (n) => '$' + n.toLocaleString('es-CL');
      if (!incluido) throw new AppError('El precio de este trabajo no incluye materiales', 422);
      if (!(boleta > incluido)) throw new AppError(`La boleta debe ser mayor que lo que ya incluye el precio (${clp(incluido)})`, 422);
      moModificada = (solicitud.moBase || 0) + boleta - incluido;
      const detalle = esRepuesto ? motivoModTarifa.split(' — ').slice(1).join(' — ') : motivoModTarifa;
      motivoModTarifa = `Repuesto de mayor valor: boleta de ${clp(boleta)}, el precio incluía ${clp(incluido)}`
        + (detalle ? ` — ${detalle}` : '');
    } else if (esRepuesto) {
      throw new AppError('Falta el valor de la boleta', 422);
    }

    if (solicitud.estado !== 'EN_TRABAJO') throw new AppError('Solo puedes modificar tarifa durante el trabajo', 409);
    // Uno a la vez, y ninguno después de uno aceptado (el adicional se cobra una sola vez
    // y un rechazo posterior borraría el valor ya acordado)
    if (['pendiente_revision', 'pendiente'].includes(solicitud.modTarifaEstado)) {
      throw new AppError('Ya tienes un ajuste esperando respuesta', 409);
    }
    if (solicitud.modTarifaEstado === 'aceptada') throw new AppError('Ya hay un ajuste aceptado para este trabajo', 409);

    const tecnico = await prisma.tecnico.findUnique({
      where: { id: req.user.id },
      select: { nombre: true, comisionPct: true },
    });
    // Mismo criterio que la cotización: lo que paga el cliente es el valor del
    // trabajo (M.O. + materiales) × (1 + comisión). Ver desglosarPagoCliente.
    const nuevoTotal = Math.round((moModificada + (solicitud.matEstimado || 0)) * (1 + tecnico.comisionPct / 100));

    // El ajuste es solo para trabajos que se complican: el valor sube y va con
    // una foto que soporte pueda revisar.
    if (moModificada <= (solicitud.moBase || 0)) throw new AppError('El nuevo valor debe ser mayor al acordado', 422);
    const [foto] = limpiarUrlsFotos([fotoDificultad], 1);
    if (!foto) throw new AppError('Falta la foto de la complicación. Súbela de nuevo.', 422);

    const original = (solicitud.moBase || 0) + (solicitud.matEstimado || 0);
    const aumentoPct = original > 0 ? (moModificada - (solicitud.moBase || 0)) / original : 0;

    let actualizada = await prisma.solicitud.update({
      where: { id: solicitud.id },
      data: {
        moModificada,
        motivoModTarifa,
        fotosTrabajo: { push: foto },
        // Todo ajuste lo valida soporte antes de llegar al cliente
        modTarifaEstado: 'pendiente_revision',
        // En revisión es la hora de envío (a los 15 min pasa al cliente, ver ajustesService);
        // al aprobarse se reinicia y desde ahí corren los 10 min del cliente
        modTarifaAt: new Date(),
        modTarifaRechazadaAt: null,
        totalFinal: nuevoTotal,
        // La decisión de un ajuste anterior no vale para este
        tarifaDecididoPorId: null,
        tarifaDecididoPorNombre: null,
        tarifaDecididoAt: null,
      },
    });

    // Auto-asignar al agente de soporte con menos casos activos
    // ahora mismo (empate → el de cuenta más antigua).
    const asignada = await asignarCasoAutomaticamente(solicitud.id);
    if (asignada) actualizada = asignada;

    // Correo a soporte (sin esperar la respuesta del proveedor)
    avisarSoporteAjuste(actualizada);

    // No se notifica al cliente todavía — queda bloqueado hasta que
    // soporte lo apruebe. Se crea un ticket en la mesa de ayuda externa
    // (ver services/ticketingProvider.js); si no está configurada
    // todavía, queda pendiente para revisar en el panel de soporte.
    const ticketId = await crearTicketAjusteTarifa({ solicitud: actualizada, tecnico, aumentoPct: aumentoPct * 100 });
    if (ticketId) {
      actualizada = await prisma.solicitud.update({
        where: { id: solicitud.id },
        data: { ticketSoporteId: ticketId },
      });
    }
    console.log(`[ModTarifa] Solicitud ${solicitud.id} en revisión — aumento ${(aumentoPct * 100).toFixed(1)}%${ticketId ? ` — ticket ${ticketId}` : ''}`);

    res.json({
      message: 'FixYa revisará tu ajuste antes de enviarlo al cliente.',
      solicitud: actualizada,
      requiereRevision: true,
    });
  } catch (err) {
    next(err);
  }
};

// ─────────────────────────────────────────────
// Lógica compartida: aplicar la decisión de soporte
// sobre un ajuste de tarifa en revisión. La llama tanto
// la ruta HTTP protegida con clave (revisarModTarifa,
// para probar/operar manualmente) como el webhook de la
// mesa de ayuda externa (webhookSoporte, más abajo) —
// es el único punto donde vive esta lógica de negocio,
// para que cambiar de proveedor no la duplique ni la rompa.
// ─────────────────────────────────────────────
async function aplicarDecisionTarifa(io, solicitudId, decision, decididoPor = null) {
  if (!['aprobar', 'rechazar'].includes(decision)) {
    throw new AppError('decision debe ser aprobar o rechazar', 422);
  }

  const solicitud = await prisma.solicitud.findUnique({ where: { id: solicitudId } });
  if (!solicitud) throw new AppError('Solicitud no encontrada', 404);
  if (solicitud.modTarifaEstado !== 'pendiente_revision') {
    throw new AppError('No hay un ajuste pendiente de revisión', 409);
  }

  const auditoria = decididoPor ? {
    tarifaDecididoPorId: decididoPor.id,
    tarifaDecididoPorNombre: decididoPor.nombre,
    tarifaDecididoAt: new Date(),
  } : {};

  if (decision === 'aprobar') {
    if (solicitud.estado !== 'EN_TRABAJO') throw new AppError('El trabajo ya no está en curso: solo se puede rechazar', 409);

    const actualizada = await prisma.solicitud.update({
      where: { id: solicitud.id },
      data: { modTarifaEstado: 'pendiente', modTarifaAt: new Date(), ...auditoria },
    });

    await notificarUsuario(io, solicitud.usuarioId, {
      tipo: 'mod_tarifa',
      titulo: 'Cambio de tarifa solicitado ⚠️',
      cuerpo: `El técnico solicita ajustar la tarifa. Nuevo total estimado: $${Math.round(solicitud.totalFinal).toLocaleString('es-CL')}`,
      solicitudId: solicitud.id,
    });
    await notificarTecnico(io, solicitud.tecnicoId, {
      tipo: 'tarifa_aprobada',
      titulo: 'FixYa aprobó tu ajuste ✅',
      cuerpo: 'Ahora decide el cliente: tiene 10 minutos para responder.',
      solicitudId: solicitud.id,
    });

    return { message: 'Aprobado — cliente notificado', solicitud: actualizada };
  }

  const actualizada = await prisma.solicitud.update({
    where: { id: solicitud.id },
    data: { modTarifaEstado: 'rechazada', moModificada: null, totalFinal: null, ...auditoria },
  });

  await notificarTecnico(io, solicitud.tecnicoId, {
    tipo: 'tarifa_rechazada',
    titulo: 'Ajuste no aprobado ❌',
    cuerpo: 'FixYa no validó este ajuste: se mantiene el valor acordado. Contacta a soporte si tienes dudas.',
    solicitudId: solicitud.id,
  });

  return { message: 'Rechazado — técnico notificado', solicitud: actualizada };
}

// ─────────────────────────────────────────────
// Soporte aprueba/rechaza un ajuste de tarifa —
// protegido con clave compartida. Uso manual/operativo
// directo (curl, Railway); lo normal es el panel de soporte.
// ─────────────────────────────────────────────
exports.revisarModTarifa = async (req, res, next) => {
  try {
    const adminKey = req.headers['x-admin-key'];
    if (!adminKey || !process.env.ADMIN_KEY || adminKey !== process.env.ADMIN_KEY) {
      throw new AppError('No autorizado', 403);
    }

    const resultado = await aplicarDecisionTarifa(req.io, req.params.id, req.body.decision);
    res.json(resultado);
  } catch (err) {
    next(err);
  }
};

exports.aplicarDecisionTarifa = aplicarDecisionTarifa;

// ─────────────────────────────────────────────
// Debug — crea una solicitud de prueba ya con un ajuste
// de tarifa en modTarifaEstado 'pendiente_revision', para
// probar el panel de soporte sin pasar por todo el flujo
// cliente→técnico→pago→en_trabajo. Protegido con ADMIN_KEY,
// mismo patrón que revisarModTarifa/_debug_flow.
// ─────────────────────────────────────────────
exports.debugCrearCasoModTarifa = async (req, res, next) => {
  try {
    const adminKey = req.headers['x-admin-key'];
    if (!adminKey || !process.env.ADMIN_KEY || adminKey !== process.env.ADMIN_KEY) {
      throw new AppError('No autorizado', 403);
    }

    const usuario = await prisma.usuario.findUnique({ where: { email: 'felipe.salazar.b98@gmail.com' } });
    const tecnico = await prisma.tecnico.findUnique({ where: { email: 'tecnico@fixya.cl' } });
    const rubro = await prisma.rubro.findUnique({ where: { nombre: 'gasfiteria' } });
    if (!usuario || !tecnico || !rubro) throw new AppError('Faltan datos de prueba (usuario/técnico/rubro)', 500);

    const moBase = 25000;
    const matEstimado = 5000;
    const moModificada = 45000; // +50% sobre moBase+matEstimado → dispara pendiente_revision
    const totalFinal = Math.round((moModificada + matEstimado) * (1 + tecnico.comisionPct / 100));

    const solicitud = await prisma.solicitud.create({
      data: {
        codigo: generarCodigo(),
        usuarioId: usuario.id,
        rubroId: rubro.id,
        tecnicoId: tecnico.id,
        trabajo: '[PRUEBA] Reparación con ajuste de tarifa',
        descripcion: 'Solicitud de prueba generada para verificar el panel de soporte.',
        urgencia: 'normal',
        moBase,
        matEstimado,
        totalEstimado: moBase + matEstimado,
        direccion: 'Av. Apoquindo 3000, Las Condes',
        comuna: 'Las Condes',
        estado: 'EN_TRABAJO',
        tecnicoAceptoAt: new Date(),
        tecnicoEnCaminoAt: new Date(),
        trabajoInicioAt: new Date(),
        moModificada,
        motivoModTarifa: '[PRUEBA] Se encontró una cañería adicional en mal estado.',
        modTarifaEstado: 'pendiente_revision',
        totalFinal,
      },
    });

    const asignada = await asignarCasoAutomaticamente(solicitud.id);

    res.status(201).json({ message: 'Caso de prueba creado', solicitud: asignada || solicitud });
  } catch (err) { next(err); }
};

// Debug — crea una solicitud de prueba con una disputa ya abierta,
// más su Pago en escrow (con un proveedorId ficticio — sirve para
// probar la resolución 'liberar', pero NO los reembolsos reales,
// que requieren un token de Flow genuino de un pago real). Protegido
// con ADMIN_KEY, mismo patrón que debugCrearCasoModTarifa.
exports.debugCrearCasoDisputa = async (req, res, next) => {
  try {
    const adminKey = req.headers['x-admin-key'];
    if (!adminKey || !process.env.ADMIN_KEY || adminKey !== process.env.ADMIN_KEY) {
      throw new AppError('No autorizado', 403);
    }

    const usuario = await prisma.usuario.findUnique({ where: { email: 'felipe.salazar.b98@gmail.com' } });
    const tecnico = await prisma.tecnico.findUnique({ where: { email: 'tecnico@fixya.cl' } });
    const rubro = await prisma.rubro.findUnique({ where: { nombre: 'gasfiteria' } });
    if (!usuario || !tecnico || !rubro) throw new AppError('Faltan datos de prueba (usuario/técnico/rubro)', 500);

    const moBase = 25000;
    const matEstimado = 5000;
    // Cliente paga (M.O. + materiales) × (1 + comisión); el técnico recibe M.O. + materiales
    const comisionMonto = Math.round(((moBase + matEstimado) * tecnico.comisionPct) / 100);
    const monto = moBase + matEstimado + comisionMonto;

    const solicitud = await prisma.solicitud.create({
      data: {
        codigo: generarCodigo(),
        usuarioId: usuario.id,
        rubroId: rubro.id,
        tecnicoId: tecnico.id,
        trabajo: '[PRUEBA] Reparación con disputa',
        descripcion: 'Solicitud de prueba generada para verificar el panel de soporte.',
        urgencia: 'normal',
        moBase,
        matEstimado,
        totalEstimado: moBase + matEstimado,
        totalFinal: moBase + matEstimado,
        direccion: 'Av. Apoquindo 3000, Las Condes',
        comuna: 'Las Condes',
        estado: 'DISPUTADO',
        tecnicoAceptoAt: new Date(),
        tecnicoEnCaminoAt: new Date(),
        trabajoInicioAt: new Date(),
        trabajoFinAt: new Date(),
        disputaMotivo: '[PRUEBA] El técnico dejó una fuga activa después de la reparación.',
        disputaFotos: [],
        disputaEstado: 'abierta',
        disputaAbiertaAt: new Date(),
      },
    });

    await prisma.pago.create({
      data: {
        solicitudId: solicitud.id,
        tecnicoId: tecnico.id,
        monto,
        comisionPct: tecnico.comisionPct,
        comisionMonto,
        montoTecnico: monto - comisionMonto,
        metodo: 'flow',
        tipo: 'inicial',
        estado: 'EN_ESCROW',
        proveedorId: 'TEST-TOKEN-NO-VALIDO',
        escrowAt: new Date(),
      },
    });

    const asignada = await asignarDisputaAutomaticamente(solicitud.id);

    res.status(201).json({ message: 'Caso de prueba creado', solicitud: asignada || solicitud });
  } catch (err) { next(err); }
};

// Debug — borra una solicitud de prueba creada por el endpoint de
// arriba (o cualquier otra, con cuidado). Protegido con ADMIN_KEY.
exports.debugEliminarSolicitud = async (req, res, next) => {
  try {
    const adminKey = req.headers['x-admin-key'];
    if (!adminKey || !process.env.ADMIN_KEY || adminKey !== process.env.ADMIN_KEY) {
      throw new AppError('No autorizado', 403);
    }

    const solicitud = await prisma.solicitud.findUnique({ where: { id: req.params.id } });
    if (!solicitud) throw new AppError('Solicitud no encontrada', 404);
    if (!solicitud.trabajo.startsWith('[PRUEBA]')) {
      throw new AppError('Solo se pueden borrar solicitudes marcadas [PRUEBA] por este endpoint', 409);
    }

    await prisma.pago.deleteMany({ where: { solicitudId: req.params.id } });
    await prisma.mensajeChat.deleteMany({ where: { solicitudId: req.params.id } });
    await prisma.solicitud.delete({ where: { id: req.params.id } });
    res.json({ message: 'Solicitud de prueba eliminada', id: req.params.id });
  } catch (err) { next(err); }
};

// ─────────────────────────────────────────────
// Webhook entrante de la mesa de ayuda externa (hoy Freshdesk,
// configurado como Automation → Trigger Webhook cuando el operador
// resuelve el ticket). Protegido con la misma clave compartida que
// revisarModTarifa. Si el día de mañana se cambia de proveedor o se
// reemplaza por un panel propio, solo cambia quién llama a este
// endpoint (o se llama directo a aplicarDecisionTarifa) — la lógica
// de negocio de arriba no se toca.
// ─────────────────────────────────────────────
exports.webhookSoporte = async (req, res, next) => {
  try {
    const adminKey = req.headers['x-admin-key'];
    if (!adminKey || !process.env.ADMIN_KEY || adminKey !== process.env.ADMIN_KEY) {
      throw new AppError('No autorizado', 403);
    }

    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(422).json({ errors: errors.array() });

    const { solicitud_id, decision } = req.body;
    const resultado = await aplicarDecisionTarifa(req.io, solicitud_id, decision);
    res.json(resultado);
  } catch (err) {
    next(err);
  }
};

// ─────────────────────────────────────────────
// Cliente responde modificación de tarifa
// ─────────────────────────────────────────────
exports.responderModTarifa = async (req, res, next) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(422).json({ errors: errors.array() });

    const { decision } = req.body; // 'aceptar' | 'rechazar'
    const solicitud = await getSolicitudPropia(req.params.id, req.user.id, 'usuario');

    if (solicitud.modTarifaEstado !== 'pendiente') throw new AppError('No hay modificación pendiente', 409);

    const data = { modTarifaEstado: decision === 'aceptar' ? 'aceptada' : 'rechazada' };
    if (decision === 'rechazar') {
      data.moModificada = null;
      data.totalFinal = null;
      data.modTarifaRechazadaAt = new Date(); // rechazo del cliente: habilita el retiro
    }

    const actualizada = await prisma.solicitud.update({
      where: { id: solicitud.id },
      data,
    });

    const msg = decision === 'aceptar'
      ? 'Tarifa aceptada. El técnico fue notificado.'
      : 'Tarifa rechazada. El técnico fue notificado.';

    await notificarTecnico(req.io, solicitud.tecnicoId, {
      tipo: decision === 'aceptar' ? 'tarifa_aceptada' : 'tarifa_rechazada',
      titulo: decision === 'aceptar' ? 'Tarifa aceptada ✅' : 'Tarifa rechazada ❌',
      cuerpo: decision === 'aceptar'
        ? 'El cliente aceptó el nuevo precio. Espera el aviso de pago antes de seguir con lo adicional.'
        : 'El cliente rechazó el ajuste de precio.',
      solicitudId: solicitud.id,
    });

    // Con tarjeta guardada, el adicional se cobra en el acto. Si no se puede, la
    // aceptación vale igual y la app ofrece pagarlo.
    let cobro = null;
    if (decision === 'aceptar') {
      try {
        const completa = await prisma.solicitud.findUnique({
          where: { id: solicitud.id },
          include: { tecnico: true },
        });
        const pago = await prepararPagoAdicional(completa);
        cobro = await cobrarConTarjeta(req.io, pago.id);
      } catch (e) {
        console.error('[adicional] no se pudo cobrar al aceptar', solicitud.id, e.message);
        cobro = { ok: false, mensaje: 'No se pudo cobrar el adicional.' };
      }
    }

    res.json({ message: msg, solicitud: actualizada, cobro });
  } catch (err) {
    next(err);
  }
};

// ─────────────────────────────────────────────
// Cliente confirma que los materiales están OK
// ─────────────────────────────────────────────
exports.confirmarMateriales = async (req, res, next) => {
  try {
    const solicitud = await getSolicitudPropia(req.params.id, req.user.id, 'usuario');

    const estadosValidos = ['EN_TRABAJO', 'ESPERANDO_CONF', 'COMPLETADO'];
    if (!estadosValidos.includes(solicitud.estado)) {
      throw new AppError('Estado inválido para confirmar materiales', 409);
    }
    if (solicitud.materialesConfirmados) {
      return res.json({ message: 'Materiales ya confirmados', solicitud });
    }

    const actualizada = await prisma.solicitud.update({
      where: { id: solicitud.id },
      data: { materialesConfirmados: true },
    });

    res.json({ message: 'Materiales confirmados', solicitud: actualizada });
  } catch (err) {
    next(err);
  }
};

// ─────────────────────────────────────────────
// Cliente reporta materiales faltantes
// ─────────────────────────────────────────────
exports.reportarFaltante = async (req, res, next) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(422).json({ errors: errors.array() });

    const { detalle } = req.body;
    const solicitud = await getSolicitudPropia(req.params.id, req.user.id, 'usuario');

    if (solicitud.estado !== 'EN_TRABAJO') {
      throw new AppError('Estado inválido para reportar faltante', 409);
    }

    const actualizada = await prisma.solicitud.update({
      where: { id: solicitud.id },
      data: { reporteFaltante: detalle },
    });

    if (solicitud.tecnicoId) {
      await notificarTecnico(req.io, solicitud.tecnicoId, {
        tipo: 'reporte_faltante',
        titulo: 'El cliente reportó un faltante ⚠️',
        cuerpo: detalle,
        solicitudId: solicitud.id,
      });
    }

    res.json({ message: 'Reporte enviado al técnico', solicitud: actualizada });
  } catch (err) {
    next(err);
  }
};

// ─────────────────────────────────────────────
// Cancelar
// ─────────────────────────────────────────────
// Solicitud a cancelar, solo para su cliente o su técnico asignado
async function solicitudParaCancelar(req) {
  const { id, rol } = req.user;
  const solicitud = await prisma.solicitud.findUnique({
    where: { id: req.params.id },
    include: {
      pagos: true, postulaciones: true,
      usuario: { select: { email: true, flowCustomerId: true, tarjetaUltimos4: true } },
    },
  });
  if (!solicitud) throw new AppError('Solicitud no encontrada', 404);
  const esCliente = rol === 'usuario' && solicitud.usuarioId === id;
  const esTecnico = rol === 'tecnico' && solicitud.tecnicoId === id;
  if (!esCliente && !esTecnico) throw new AppError('Sin acceso', 403);
  return { solicitud, esCliente, esTecnico };
}

// "Si cancelas ahora…": la app lo muestra antes de confirmar
exports.vistaCancelacion = async (req, res, next) => {
  try {
    const { solicitud, esCliente } = await solicitudParaCancelar(req);
    const r = evaluarCancelacion(solicitud, solicitud.pagos, req.user.rol);
    const { permitido, status, cargoVisita, cargoTecnico, reembolso, tardia } = r;
    let { mensaje } = r;
    const pideMotivo = !r.porTarifa && !r.porAusencia;
    // Antes de confirmar, el técnico sabe qué le pasará si esta cancelación cuenta como falla
    if (!esCliente && permitido && tardia && pideMotivo) {
      const n = await fallasVigentes(req.user.id) + 1;
      mensaje += ` Será tu ${n}ª falla en 30 días: ${consecuenciaTexto(n)}.`;
    }
    // El técnico nunca recibe lo que pagó el cliente
    res.json(esCliente
      ? { permitido, status, mensaje, cargoVisita, reembolso }
      : { permitido, status, mensaje, cargoVisita: cargoTecnico, tardia, pideMotivo });
  } catch (err) { next(err); }
};

// A qué distancia del domicilio estaba el técnico al cancelar: con la ubicación que
// manda su teléfono al retirarse o, si no viene (o cancela el cliente), con la última
// que compartió en los 15 min anteriores. Soporte la usa para detectar arreglos por fuera.
const UBICACION_VIGENTE_MS = 15 * 60 * 1000;
async function distanciaAlCancelar(solicitud, enviada) {
  if (!solicitud.tecnicoId || !solicitud.latitud || !solicitud.longitud) return {};
  let { lat, lng } = enviada;
  let cuando = new Date();
  if (typeof lat !== 'number' || typeof lng !== 'number') {
    const t = await prisma.tecnico.findUnique({
      where: { id: solicitud.tecnicoId },
      select: { latitud: true, longitud: true, ubicacionAt: true },
    });
    if (!t?.latitud || !t.longitud || !t.ubicacionAt || cuando - new Date(t.ubicacionAt) > UBICACION_VIGENTE_MS) return {};
    lat = t.latitud;
    lng = t.longitud;
    cuando = t.ubicacionAt;
  }
  const km = calcularDistanciaKm(lat, lng, solicitud.latitud, solicitud.longitud);
  return { distanciaM: Math.round(km * 1000), ubicacionAt: cuando };
}

// Devuelve en Flow lo retenido, menos el cargo de visita. Si falla la primera
// devolución no se ha movido nada y se aborta; si falla una posterior se sigue y
// queda anotada como pendiente para soporte.
async function devolverPagos(solicitud, cargoVisita, concepto = 'Cargo de visita') {
  const retenidos = solicitud.pagos
    .filter(p => p.estado === 'EN_ESCROW')
    .sort((a, b) => (a.tipo === 'inicial' ? -1 : b.tipo === 'inicial' ? 1 : 0));

  let porDescontar = cargoVisita;
  let reembolsado = 0;
  let pendiente = 0;
  let procesados = 0;
  let porAceptar = false; // alguna devolución necesita que el cliente la acepte
  for (const pago of retenidos) {
    const descuento = Math.min(porDescontar, pago.monto);
    porDescontar -= descuento;
    const monto = pago.monto - descuento;
    let devolucion = {};
    if (monto > 0) {
      let ok = false;
      let motivoFlow = '';
      try {
        // Lo que se retiene (cargo de visita) se puede cobrar aparte a la tarjeta
        const aparte = descuento > 0 && tarjetaDe(solicitud.usuario)
          ? { customerId: solicitud.usuario.flowCustomerId, subject: `FixYa · ${concepto} · ${solicitud.trabajo} · ${solicitud.codigo}` }
          : null;
        const r = await devolver(pago, { amount: monto, receiverEmail: solicitud.usuario.email, aparte });
        ok = r.ok;
        if (ok) devolucion = r.campos;
        if (ok && !r.automatico) porAceptar = true;
        if (!ok) {
          motivoFlow = `${r.data?.code ?? ''} ${r.data?.message ?? ''}`.trim();
          console.error('[cancelar] Flow rechazó el reembolso', pago.id, r.data);
        }
      } catch (e) {
        motivoFlow = e.message;
        console.error('[cancelar] Error al reembolsar', pago.id, e.message);
      }
      if (!ok) {
        if (procesados === 0) {
          // Solo en pruebas: mostrar lo que respondió Flow, para no depender del log
          const detalle = process.env.FLOW_ENV !== 'production' && motivoFlow ? ` [Pruebas, Flow: ${motivoFlow}]` : '';
          throw new AppError('No pudimos procesar la devolución, así que la solicitud no se canceló. Intenta de nuevo o escribe a soporte.' + detalle, 502);
        }
        console.error(`[REEMBOLSO PENDIENTE] pago ${pago.id} · $${monto} · solicitud ${solicitud.codigo}`);
        pendiente += monto;
        continue;
      }
      reembolsado += monto;
    }
    procesados++;
    await prisma.pago.update({ where: { id: pago.id }, data: { estado: 'REEMBOLSADO', ...devolucion } });
  }
  return { reembolsado, pendiente, porAceptar };
}

// El técnico se bajó: la solicitud vuelve a buscar técnico como una copia nueva,
// para que el siguiente no herede el chat ni el pago (con ellos vería la dirección
// exacta sin que el cliente haya pagado). Conserva su fecha, y con ella la prioridad.
async function republicarSolicitud(io, s) {
  // Ninguno de los que ya cancelaron este trabajo lo vuelve a recibir
  const excluidos = [s.tecnicoId, ...await tecnicosQueCancelaron(s.id)];
  const otros = s.postulaciones.filter(p => !excluidos.includes(p.tecnicoId));
  const nueva = await prisma.solicitud.create({
    data: {
      codigo: generarCodigo(),
      usuarioId: s.usuarioId,
      rubroId: s.rubroId,
      trabajo: s.trabajo,
      descripcion: s.descripcion,
      urgencia: s.urgencia,
      moBase: s.moBase,
      matEstimado: s.matEstimado,
      totalEstimado: s.totalEstimado,
      latitud: s.latitud,
      longitud: s.longitud,
      direccion: s.direccion,
      comuna: s.comuna,
      fotosProblema: s.fotosProblema,
      agendado: s.agendado,
      fechaAgendada: s.fechaAgendada,
      bloqueHorario: s.bloqueHorario,
      createdAt: s.createdAt,
      estado: otros.length ? 'CON_POSTULANTES' : 'PENDIENTE',
      postulaciones: {
        create: otros.map(p => ({ tecnicoId: p.tecnicoId, mensaje: p.mensaje, tiempoEta: p.tiempoEta, llegadaAt: p.llegadaAt })),
      },
    },
    include: { usuario: { select: { nombre: true, telefono: true } }, rubro: true },
  });
  // Enlace desde la original: la app del cliente la sigue aunque haya estado cerrada
  await prisma.solicitud.update({ where: { id: s.id }, data: { reemplazadaPorId: nueva.id } });
  await notificarTecnicos(io, nueva, { excluirIds: excluidos });
  return nueva;
}

exports.cancelar = async (req, res, next) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(422).json({ errors: errors.array() });

    const { motivo } = req.body;
    const { id, rol } = req.user;
    const { solicitud, esCliente, esTecnico } = await solicitudParaCancelar(req);

    const r = evaluarCancelacion(solicitud, solicitud.pagos, rol);
    if (!r.permitido) throw new AppError(r.mensaje, r.status);
    const tipo = r.noLlego ? 'no_llego' : r.porAusencia ? 'ausente' : r.porTarifa ? 'ajuste' : esCliente ? 'cliente' : 'tecnico';
    // "No puedo ir": el técnico tiene que decir por qué
    if (tipo === 'tecnico' && (motivo === 'Cancelado por el técnico' || String(motivo).length < 5)) {
      throw new AppError('Indica por qué no puedes ir. Si no te lo pregunta, cierra y vuelve a abrir la app.', 422);
    }
    // Queda anotado aunque la app mande el motivo genérico
    const motivoFinal = r.noLlego ? 'El técnico no llegó' : r.porAusencia ? 'El cliente no estaba en el domicilio'
      : r.porTarifa ? 'No se acordó la nueva tarifa' : String(motivo).slice(0, 300);
    // Si falla el cálculo, la cancelación sigue igual
    const distancia = await distanciaAlCancelar(solicitud, esTecnico ? req.body : {}).catch(() => ({}));

    // Solo una petición pasa de aquí (doble toque o dos teléfonos): evita devolver dos veces
    const tomada = await prisma.solicitud.updateMany({
      where: { id: solicitud.id, estado: solicitud.estado },
      data: { estado: 'CANCELADO', canceladoAt: new Date(), motivoCancelacion: motivoFinal },
    });
    if (tomada.count === 0) throw new AppError('La solicitud cambió mientras la cancelabas. Vuelve a intentarlo.', 409);

    let reembolsado = 0;
    let pendiente = 0;
    let porAceptar = false;
    try {
      ({ reembolsado, pendiente, porAceptar } = await devolverPagos(solicitud, r.cargoVisita, r.soloComision ? 'Gastos operativos' : undefined));
    } catch (e) {
      await prisma.solicitud.update({
        where: { id: solicitud.id },
        data: { estado: solicitud.estado, canceladoAt: null, motivoCancelacion: null },
      });
      throw e;
    }
    await actualizarAvisosDeTrabajo(solicitud.id); // el aviso de "Nuevo trabajo" ya no vale

    // El cargo de visita sale de lo que pagó el cliente. Cuando cancela el cliente, el
    // técnico recibe los $5.000 y el resto es la comisión de FixYa. Si es todo para FixYa
    // (retiro por ajuste de tarifa) no se genera pago al técnico: la plata ya quedó
    // retenida al devolver menos.
    if (r.cargoTecnico > 0 && solicitud.tecnicoId) {
      const comisionMonto = r.cargoVisita - r.cargoTecnico;
      await prisma.pago.create({
        data: {
          solicitudId: solicitud.id,
          tecnicoId: solicitud.tecnicoId,
          monto: r.cargoVisita,
          comisionPct: comisionMonto ? solicitud.pagos.find(p => p.tipo === 'inicial')?.comisionPct || 0 : 0,
          comisionMonto,
          montoTecnico: r.cargoTecnico,
          metodo: 'flow',
          tipo: 'cargo_visita',
          estado: 'LIBERADO',
          liberadoAt: new Date(),
        },
      });
    }

    const registro = await prisma.cancelacion.create({
      data: {
        solicitudId: solicitud.id,
        canceladoPor: rol,
        autorId: id,
        tecnicoId: solicitud.tecnicoId,
        estadoAnterior: solicitud.estado,
        tardia: r.tardia || r.noLlego, // la falta es del técnico
        cargoVisita: r.cargoVisita,
        montoReembolsado: reembolsado,
        motivo: motivoFinal,
        tipo,
        ...distancia,
      },
    });
    // Sanciones al técnico: si algo falla aquí, la cancelación queda igual
    await aplicarEscala(req.io, registro).catch(e => console.error('[sanciones]', solicitud.codigo, e.message));

    const pesos = (n) => '$' + Math.round(n).toLocaleString('es-CL');
    const avisoPendiente = pendiente ? ' Parte de la devolución quedó pendiente: soporte la revisará.' : '';
    const avisoAceptar = reembolsado ? ` ${porAceptar ? AVISO_ACEPTAR_REEMBOLSO : AVISO_DEVUELTO_TARJETA}` : '';
    // Notificar a la otra parte
    if (esCliente && solicitud.tecnicoId) {
      await notificarTecnico(req.io, solicitud.tecnicoId, {
        tipo: 'trabajo_cancelado',
        titulo: 'Trabajo cancelado',
        cuerpo: r.cargoTecnico
          ? `El cliente canceló "${solicitud.trabajo}". Se te reconoce un cargo de visita de ${pesos(r.cargoTecnico)}.`
          : r.noLlego ? `El cliente canceló "${solicitud.trabajo}" porque no llegaste a tiempo.`
          : `El cliente canceló "${solicitud.trabajo}". Sin costo para ti.`,
        solicitudId: solicitud.id,
      });
    } else if (esTecnico && (r.porTarifa || r.porAusencia)) {
      // No se republica: o no hubo acuerdo de precio o no había nadie
      await notificarUsuario(req.io, solicitud.usuarioId, {
        tipo: 'trabajo_cancelado',
        titulo: 'El técnico se retiró',
        cuerpo: `${r.porAusencia ? 'No había nadie en el domicilio.' : 'No se acordó la nueva tarifa.'} Se cobra el cargo de visita de ${pesos(r.cargoVisita)} y te devolvemos ${pesos(reembolsado)}.${avisoAceptar}${avisoPendiente}`,
        solicitudId: solicitud.id,
      });
    } else if (esTecnico) {
      const nueva = await republicarSolicitud(req.io, solicitud);
      await notificarUsuario(req.io, solicitud.usuarioId, {
        tipo: 'trabajo_cancelado',
        titulo: 'Técnico canceló el trabajo',
        cuerpo: `${reembolsado ? `Te devolvemos ${pesos(reembolsado)}.${avisoAceptar} ` : ''}Tu solicitud volvió a buscar técnico.${avisoPendiente}`,
        solicitudId: solicitud.id,
        nuevaSolicitudId: nueva.id,
        nuevoCodigo: nueva.codigo,
      });
    }

    if (!esCliente) {
      return res.json({ message: 'Trabajo cancelado', cargoVisita: r.cargoTecnico });
    }
    const message = r.cargoVisita
      ? `Solicitud cancelada. ${r.soloComision ? 'Gastos operativos' : 'Cargo de visita'} ${pesos(r.cargoVisita)}, devolución ${pesos(reembolsado)}.`
      : reembolsado ? `Solicitud cancelada. Te devolvemos ${pesos(reembolsado)}.` : 'Solicitud cancelada';
    res.json({ message: message + avisoAceptar + avisoPendiente, cargoVisita: r.cargoVisita, reembolsado, reembolsoPendiente: pendiente });
  } catch (err) {
    next(err);
  }
};

// ─────────────────────────────────────────────
// Helpers privados
// ─────────────────────────────────────────────
async function getSolicitudPropia(id, usuarioId, rol) {
  const solicitud = await prisma.solicitud.findUnique({ where: { id } });
  if (!solicitud) throw new AppError('Solicitud no encontrada', 404);
  const campo = rol === 'usuario' ? 'usuarioId' : 'tecnicoId';
  if (solicitud[campo] !== usuarioId) throw new AppError('Sin acceso', 403);
  return solicitud;
}

async function getSolicitudTecnico(id, tecnicoId) {
  const solicitud = await prisma.solicitud.findUnique({ where: { id } });
  if (!solicitud) throw new AppError('Solicitud no encontrada', 404);
  if (solicitud.tecnicoId !== tecnicoId) throw new AppError('Sin acceso', 403);
  return solicitud;
}

function getTrabajosSEC() {
  return TRABAJOS_SEC;
}
