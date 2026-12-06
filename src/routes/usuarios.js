const prisma = require('../lib/prisma');
const express = require('express');
const router = express.Router();
const { body } = require('express-validator');
const { validationResult } = require('express-validator');

const { authenticate } = require('../middlewares/authenticate');
const { soloRol } = require('../middlewares/soloRol');
const { AppError } = require('../utils/AppError');
const { normalizarTelefono, esUrlFotoPropia } = require('../utils/helpers');
const multer = require('multer');



// ── USUARIOS ──────────────────────────────────────────────────

// GET /api/usuarios/perfil — con las cifras reales de la pantalla de perfil
router.get('/perfil', authenticate, soloRol('usuario'), async (req, res, next) => {
  try {
    const [usuario, trabajosRealizados, rating] = await Promise.all([
      prisma.usuario.findUnique({
        where: { id: req.user.id },
        select: {
          id: true, nombre: true, email: true, telefono: true,
          avatarUrl: true, emailVerificado: true, createdAt: true,
        },
      }),
      prisma.solicitud.count({ where: { usuarioId: req.user.id, estado: 'COMPLETADO' } }),
      // Lo que los técnicos le han puesto como cliente
      prisma.rating.aggregate({ where: { clienteId: req.user.id, estrellasCliente: { not: null } }, _avg: { estrellasCliente: true }, _count: { estrellasCliente: true } }),
    ]);
    if (!usuario) throw new AppError('Usuario no encontrado', 404);
    res.json({
      usuario: {
        ...usuario,
        trabajosRealizados,
        ratingComoCliente: rating._count.estrellasCliente ? Math.round(rating._avg.estrellasCliente * 10) / 10 : null,
      },
    });
  } catch (err) { next(err); }
});

// PATCH /api/usuarios/perfil
router.patch('/perfil', authenticate, soloRol('usuario'), [
  body('nombre').optional().trim().notEmpty(),
  body('telefono').optional().customSanitizer(v => normalizarTelefono(v) || '').notEmpty().withMessage('Teléfono inválido. Ej: +56 9 1234 5678'),
  body('avatarUrl').optional({ nullable: true }).custom(v => v === null || esUrlFotoPropia(v)).withMessage('Foto inválida'),
], async (req, res, next) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(422).json({ error: errors.array()[0].msg, errors: errors.array() });

    const { nombre, telefono, fcmToken, avatarUrl } = req.body;
    const data = {};
    if (nombre) data.nombre = nombre;
    if (telefono) data.telefono = telefono;
    if (fcmToken) data.fcmToken = fcmToken;
    if (avatarUrl !== undefined) data.avatarUrl = avatarUrl;

    const usuario = await prisma.usuario.update({
      where: { id: req.user.id },
      data,
      select: { id: true, nombre: true, email: true, telefono: true, avatarUrl: true },
    });

    res.json({ usuario });
  } catch (err) { next(err); }
});

module.exports = router;
