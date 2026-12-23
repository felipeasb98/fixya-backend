const prisma = require('../lib/prisma');
const express = require('express');
const router = express.Router();
const { body } = require('express-validator');
const { validationResult } = require('express-validator');

const { authenticate } = require('../middlewares/authenticate');
const { soloRol } = require('../middlewares/soloRol');
const { AppError } = require('../utils/AppError');
const { requiereSec, secVigente } = require('../utils/sec');
const { notificarUsuario } = require('../services/notificacionService');
const { solicitudesVetadas } = require('../utils/vetos');
const { tecnicosOcupados, MSJ_OCUPADO } = require('../utils/ocupado');
const { tecnicosSuspendidos, mensajeSuspendido } = require('../utils/sanciones');
const { ofertaVencida } = require('../utils/plazos');
const { contieneContacto, AVISO_CONTACTO } = require('../utils/contacto');
const { direccionAproximada } = require('../utils/direccion');
const { emitirAUsuario } = require('../services/socketService');



// POST /api/postulaciones — Técnico se postula
router.post('/', authenticate, soloRol('tecnico'), [
  body('solicitudId').notEmpty(),
  body('tiempoEta').optional().isInt({ min: 1, max: 720 }),
  body('llegadaAt').optional().isISO8601(),
  body('mensaje').optional().trim().isLength({ max: 500 }).withMessage('El mensaje es demasiado largo (máximo 500 caracteres)'),
], async (req, res, next) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(422).json({ errors: errors.array() });

    const { solicitudId, mensaje } = req.body;
    // El mensaje lo ve el cliente antes de elegir y pagar
    if (contieneContacto(mensaje)) throw new AppError(AVISO_CONTACTO, 422);
    const tiempoEta = req.body.tiempoEta ? Number(req.body.tiempoEta) : undefined;
    const tecnicoId = req.user.id;

    const solicitud = await prisma.solicitud.findUnique({ where: { id: solicitudId }, include: { rubro: { select: { nombre: true } } } });
    if (!solicitud) throw new AppError('Solicitud no encontrada', 404);
    if (!['PENDIENTE', 'CON_POSTULANTES'].includes(solicitud.estado)) {
      throw new AppError('Esta solicitud ya no acepta postulaciones', 409);
    }

    if ((await solicitudesVetadas(tecnicoId)).includes(solicitudId)) {
      throw new AppError('Cancelaste este trabajo, así que no puedes volver a postular', 409);
    }

    const suspendidos = await tecnicosSuspendidos([tecnicoId]);
    if (suspendidos.has(tecnicoId)) throw new AppError(mensajeSuspendido(suspendidos.get(tecnicoId)), 409);

    const tieneRubro = await prisma.tecnicoRubro.findFirst({
      where: { tecnicoId, rubroId: solicitud.rubroId },
    });
    if (!tieneRubro) throw new AppError('No tienes el rubro requerido', 403);

    // Con un trabajo inmediato asignado solo puede tomar agendados
    if (!solicitud.agendado && (await tecnicosOcupados([tecnicoId])).has(tecnicoId)) {
      throw new AppError(MSJ_OCUPADO, 409);
    }

    // Trabajos SEC: solo con certificación vigente (antes el filtro estaba solo en
    // la lista de disponibles y se podía postular directo por la API)
    if (requiereSec(solicitud.trabajo, solicitud.rubro?.nombre)) {
      const t = await prisma.tecnico.findUnique({ where: { id: tecnicoId }, select: { secVerificado: true, secVencimiento: true } });
      if (!secVigente(t)) throw new AppError('Este trabajo requiere certificación SEC vigente', 403);
    }

    // Pedido inmediato: el técnico dice a qué hora llega, y no puede ser antes de
    // lo que demora el viaje (la app lo calcula con Google Maps; 5 min de holgura
    // por lo que tarda en enviarlo)
    let llegadaAt = null;
    if (!solicitud.agendado) {
      llegadaAt = req.body.llegadaAt ? new Date(req.body.llegadaAt) : null;
      if (!llegadaAt || !tiempoEta) throw new AppError('Indica a qué hora puedes llegar', 422);
      if (llegadaAt.getTime() < Date.now() + (tiempoEta - 5) * 60000) {
        throw new AppError(`No alcanzas a llegar a esa hora: son ${tiempoEta} min de viaje`, 422);
      }
      if (llegadaAt.getTime() > Date.now() + 12 * 60 * 60000) {
        throw new AppError('La hora de llegada puede ser máximo en 12 horas', 422);
      }
    }

    const postulacion = await prisma.postulacion.upsert({
      where: { solicitudId_tecnicoId: { solicitudId, tecnicoId } },
      update: { tiempoEta, llegadaAt, mensaje },
      create: { solicitudId, tecnicoId, tiempoEta, llegadaAt, mensaje },
      include: {
        tecnico: {
          select: {
            id: true, nombre: true, avatarUrl: true,
            ratingPromedio: true, totalRatings: true,
            trabajosCompletados: true, secVerificado: true, plan: true,
          },
        },
      },
    });

    await prisma.solicitud.update({
      where: { id: solicitudId },
      data: { estado: 'CON_POSTULANTES' },
    });

    await notificarUsuario(req.io, solicitud.usuarioId, {
      tipo: 'nuevo_postulante',
      titulo: 'Técnico disponible 👷',
      cuerpo: `${postulacion.tecnico.nombre} se postuló para "${solicitud.trabajo}"`,
      solicitudId,
    });

    res.status(201).json({ message: 'Postulación enviada', postulacion });
  } catch (err) { next(err); }
});

// GET /api/postulaciones/solicitud/:solicitudId — Ver postulantes (cliente)
router.get('/solicitud/:solicitudId', authenticate, soloRol('usuario'), async (req, res, next) => {
  try {
    const solicitud = await prisma.solicitud.findUnique({ where: { id: req.params.solicitudId } });
    if (!solicitud) throw new AppError('No encontrada', 404);
    if (solicitud.usuarioId !== req.user.id) throw new AppError('Sin acceso', 403);

    const postulaciones = await prisma.postulacion.findMany({
      where: { solicitudId: req.params.solicitudId },
      include: {
        tecnico: {
          select: {
            // Sin teléfono: antes de elegir y pagar el cliente no debe poder
            // contactar al técnico por fuera de FixYa
            id: true, nombre: true, avatarUrl: true,
            ratingPromedio: true, totalRatings: true, trabajosCompletados: true,
            secVerificado: true, secVencimiento: true, plan: true, latitud: true, longitud: true,
          },
        },
      },
      orderBy: { createdAt: 'asc' },
    });

    // Para un pedido inmediato no se ofrece a quien ya tomó otro inmediato. No se
    // borra su postulación: vuelve a aparecer si ese trabajo se cae o termina.
    const eligiendo = ['PENDIENTE', 'CON_POSTULANTES'].includes(solicitud.estado);
    const ocupados = eligiendo && !solicitud.agendado
      ? await tecnicosOcupados(postulaciones.map(p => p.tecnicoId))
      : new Set();

    // Ni a quien está suspendido
    const suspendidos = eligiendo ? await tecnicosSuspendidos(postulaciones.map(p => p.tecnicoId)) : new Map();

    // Tampoco se ofrece la que ya venció (pasó la hora a la que dijo que llegaba)
    const vigente = (p) => !ocupados.has(p.tecnicoId) && !suspendidos.has(p.tecnicoId)
      && !(eligiendo && ofertaVencida(p, solicitud.agendado));

    // La insignia SEC solo si está vigente (no vencida)
    res.json({
      total: solicitud.totalFinal || solicitud.totalEstimado, // monto de ESTE pedido
      postulaciones: postulaciones.filter(vigente).map(p => {
        const { secVencimiento, ...tec } = p.tecnico;
        // Si ya no alcanza a la hora que dijo, se muestra desde ahora más el viaje
        const llegadaEstimada = !solicitud.agendado && p.llegadaAt
          ? new Date(Math.max(p.llegadaAt.getTime(), Date.now() + (p.tiempoEta || 0) * 60000))
          : null;
        return { ...p, llegadaEstimada, tecnico: { ...tec, secVerificado: secVigente(p.tecnico) } };
      }),
    });
  } catch (err) { next(err); }
});

// El pedido todavía espera que el cliente elija
const ESTADOS_ABIERTOS = ['PENDIENTE', 'CON_POSTULANTES'];

// GET /api/postulaciones/mias — A qué postuló el técnico y todavía está abierto
router.get('/mias', authenticate, soloRol('tecnico'), async (req, res, next) => {
  try {
    const postulaciones = await prisma.postulacion.findMany({
      where: { tecnicoId: req.user.id, solicitud: { estado: { in: ESTADOS_ABIERTOS } } },
      include: { solicitud: true },
      orderBy: { createdAt: 'desc' },
    });
    // Con otro inmediato asignado, el cliente no ve sus ofertas a pedidos inmediatos
    const ocupado = (await tecnicosOcupados([req.user.id])).has(req.user.id);
    // Suspendido, no ve ninguna
    const suspendido = (await tecnicosSuspendidos([req.user.id])).has(req.user.id);

    res.json({
      postulaciones: postulaciones.map(({ solicitud: s, llegadaAt }) => ({
        suspendido,
        solicitudId:   s.id,
        trabajo:       s.trabajo,
        urgencia:      s.urgencia,
        agendado:      s.agendado,
        fechaAgendada: s.fechaAgendada,
        bloqueHorario: s.bloqueHorario,
        // Antes del pago: solo el rango de la calle
        direccion:     direccionAproximada(s.direccion, s.comuna),
        totalEstimado: s.totalEstimado,
        llegadaAt,
        enPausa:       !s.agendado && ocupado,
      })),
    });
  } catch (err) { next(err); }
});

// DELETE /api/postulaciones/:solicitudId — Técnico retira su postulación
router.delete('/:solicitudId', authenticate, soloRol('tecnico'), async (req, res, next) => {
  try {
    const { solicitudId } = req.params;
    const solicitud = await prisma.solicitud.findUnique({ where: { id: solicitudId } });
    if (!solicitud) throw new AppError('Postulación no encontrada', 404);
    // Ya elegido, la postulación guarda la hora comprometida: se cancela el trabajo
    if (!ESTADOS_ABIERTOS.includes(solicitud.estado)) {
      throw new AppError('El cliente ya eligió: no puedes retirar esta oferta', 409);
    }

    const deleted = await prisma.postulacion.deleteMany({
      where: { solicitudId, tecnicoId: req.user.id, solicitud: { estado: { in: ESTADOS_ABIERTOS } } },
    });
    if (deleted.count === 0) throw new AppError('Postulación no encontrada', 404);

    if (!await prisma.postulacion.count({ where: { solicitudId } })) {
      await prisma.solicitud.updateMany({ where: { id: solicitudId, estado: 'CON_POSTULANTES' }, data: { estado: 'PENDIENTE' } });
    }
    // Solo en vivo (sin notificación guardada): la lista del cliente se actualiza
    emitirAUsuario(solicitud.usuarioId, 'notif:oferta_retirada', { solicitudId });

    res.json({ message: 'Oferta retirada' });
  } catch (err) { next(err); }
});

module.exports = router;
