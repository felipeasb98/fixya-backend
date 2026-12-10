const prisma = require('../lib/prisma');
const express = require('express');
const router = express.Router();
const { body } = require('express-validator');
const { validationResult } = require('express-validator');

const { authenticate } = require('../middlewares/authenticate');
const { soloRol } = require('../middlewares/soloRol');
const { AppError } = require('../utils/AppError');
const { TRABAJOS_SEC, secVigente } = require('../utils/sec');
const { notificarUsuario } = require('../services/notificacionService');
const { solicitudesVetadas } = require('../utils/vetos');
const { tecnicosOcupados, MSJ_OCUPADO } = require('../utils/ocupado');



// POST /api/postulaciones — Técnico se postula
router.post('/', authenticate, soloRol('tecnico'), [
  body('solicitudId').notEmpty(),
  body('tiempoEta').optional().isInt({ min: 1, max: 120 }),
  body('mensaje').optional().trim(),
], async (req, res, next) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(422).json({ errors: errors.array() });

    const { solicitudId, tiempoEta, mensaje } = req.body;
    const tecnicoId = req.user.id;

    const solicitud = await prisma.solicitud.findUnique({ where: { id: solicitudId } });
    if (!solicitud) throw new AppError('Solicitud no encontrada', 404);
    if (!['PENDIENTE', 'CON_POSTULANTES'].includes(solicitud.estado)) {
      throw new AppError('Esta solicitud ya no acepta postulaciones', 409);
    }

    if ((await solicitudesVetadas(tecnicoId)).includes(solicitudId)) {
      throw new AppError('Cancelaste este trabajo, así que no puedes volver a postular', 409);
    }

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
    if (TRABAJOS_SEC.includes(solicitud.trabajo)) {
      const t = await prisma.tecnico.findUnique({ where: { id: tecnicoId }, select: { secVerificado: true, secVencimiento: true } });
      if (!secVigente(t)) throw new AppError('Este trabajo requiere certificación SEC vigente', 403);
    }

    const postulacion = await prisma.postulacion.upsert({
      where: { solicitudId_tecnicoId: { solicitudId, tecnicoId } },
      update: { tiempoEta, mensaje },
      create: { solicitudId, tecnicoId, tiempoEta, mensaje },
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

    // La insignia SEC solo si está vigente (no vencida)
    res.json({
      total: solicitud.totalFinal || solicitud.totalEstimado, // monto de ESTE pedido
      postulaciones: postulaciones.filter(p => !ocupados.has(p.tecnicoId)).map(p => {
        const { secVencimiento, ...tec } = p.tecnico;
        return { ...p, tecnico: { ...tec, secVerificado: secVigente(p.tecnico) } };
      }),
    });
  } catch (err) { next(err); }
});

// DELETE /api/postulaciones/:solicitudId — Técnico cancela su postulación
router.delete('/:solicitudId', authenticate, soloRol('tecnico'), async (req, res, next) => {
  try {
    const deleted = await prisma.postulacion.deleteMany({
      where: { solicitudId: req.params.solicitudId, tecnicoId: req.user.id },
    });
    if (deleted.count === 0) throw new AppError('Postulación no encontrada', 404);
    res.json({ message: 'Postulación cancelada' });
  } catch (err) { next(err); }
});

module.exports = router;
