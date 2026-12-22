const prisma = require('../lib/prisma');
const express = require('express');
const router = express.Router();

const { authenticate } = require('../middlewares/authenticate');
const { AppError } = require('../utils/AppError');
const { revisarAvisosDeTrabajo } = require('../utils/avisosTrabajo');



// GET /api/notificaciones — Mis notificaciones
router.get('/', authenticate, async (req, res, next) => {
  try {
    // Página y tamaño acotados: antes un limit enorme (o no numérico) llegaba tal cual a la base
    const pagina = Math.max(parseInt(req.query.page) || 1, 1);
    const limite = Math.min(Math.max(parseInt(req.query.limit) || 20, 1), 100);

    // Los avisos de "Nuevo trabajo" de pedidos que ya no se pueden tomar se borran u ocultan.
    // Si la revisión falla, igual se muestra la lista
    const ocultos = req.user.rol === 'tecnico'
      ? await revisarAvisosDeTrabajo(req.user.id).catch(err => { console.error('[Avisos]', err.message); return []; })
      : [];
    const mias = { destinoId: req.user.id, id: { notIn: ocultos } };

    const notificaciones = await prisma.notificacion.findMany({
      where: mias,
      orderBy: { createdAt: 'desc' },
      skip: (pagina - 1) * limite,
      take: limite,
    });

    const noLeidas = await prisma.notificacion.count({
      where: { ...mias, leida: false },
    });

    res.json({ notificaciones, noLeidas });
  } catch (err) { next(err); }
});

// PATCH /api/notificaciones/:id/leer
router.patch('/:id/leer', authenticate, async (req, res, next) => {
  try {
    await prisma.notificacion.updateMany({
      where: { id: req.params.id, destinoId: req.user.id },
      data: { leida: true },
    });
    res.json({ ok: true });
  } catch (err) { next(err); }
});

// PATCH /api/notificaciones/leer-todas
router.patch('/leer-todas', authenticate, async (req, res, next) => {
  try {
    await prisma.notificacion.updateMany({
      where: { destinoId: req.user.id, leida: false },
      data: { leida: true },
    });
    res.json({ ok: true });
  } catch (err) { next(err); }
});

// DELETE /api/notificaciones/:id — La elimina su dueño (deslizándola en la app).
// Si ya no existe responde igual: para la app el resultado es el mismo
router.delete('/:id', authenticate, async (req, res, next) => {
  try {
    const { count } = await prisma.notificacion.deleteMany({
      where: { id: req.params.id, destinoId: req.user.id },
    });
    res.json({ ok: true, eliminadas: count });
  } catch (err) { next(err); }
});

module.exports = router;
