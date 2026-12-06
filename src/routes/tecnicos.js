const prisma = require('../lib/prisma');
const express = require('express');
const router = express.Router();
const { body } = require('express-validator');
const { validationResult } = require('express-validator');

const { authenticate } = require('../middlewares/authenticate');
const { soloRol } = require('../middlewares/soloRol');
const { AppError } = require('../utils/AppError');
const { cifrar, descifrar, estaCifrado } = require('../utils/cifrado');
const { normalizarTelefono, esUrlFotoPropia } = require('../utils/helpers');
const { BANCOS, TIPOS_CUENTA, soloDigitos } = require('../utils/cuentas');

// Cuenta bancaria para la app: nunca el número completo, solo los últimos 4
function cuentaParaApp({ banco, tipoCuenta, numeroCuenta, emailBanco }) {
  if (!numeroCuenta) return null;
  let ultimos4 = null;
  try { ultimos4 = descifrar(numeroCuenta).slice(-4); } catch { /* clave distinta: no mostrar */ }
  return { banco, tipoCuenta, ultimos4, emailBanco };
}

// GET /api/tecnicos/perfil — Perfil propio del técnico
router.get('/perfil', authenticate, soloRol('tecnico'), async (req, res, next) => {
  try {
    const t = await prisma.tecnico.findUnique({
      where: { id: req.user.id },
      select: {
        id: true, nombre: true, email: true, telefono: true, avatarUrl: true, rut: true,
        activo: true, disponible: true, ratingPromedio: true, totalRatings: true,
        trabajosCompletados: true, comisionPct: true, plan: true,
        secCertificado: true, secVerificado: true, secVencimiento: true,
        banco: true, tipoCuenta: true, numeroCuenta: true, emailBanco: true,
        rubros: { include: { rubro: true } },
        createdAt: true,
      },
    });
    if (!t) throw new AppError('Técnico no encontrado', 404);

    // Cifrado de a poco: un número guardado antes sin cifrar se cifra aquí
    if (t.numeroCuenta && !estaCifrado(t.numeroCuenta)) {
      t.numeroCuenta = cifrar(t.numeroCuenta);
      await prisma.tecnico.update({ where: { id: t.id }, data: { numeroCuenta: t.numeroCuenta } });
    }

    const { banco, tipoCuenta, numeroCuenta, emailBanco, ...resto } = t;
    res.json({ tecnico: { ...resto, cuentaBancaria: cuentaParaApp({ banco, tipoCuenta, numeroCuenta, emailBanco }) } });
  } catch (err) { next(err); }
});

// PUT /api/tecnicos/cuenta-bancaria — Registrar o corregir la cuenta donde se
// le pagan los trabajos. El número se guarda cifrado.
router.put('/cuenta-bancaria', authenticate, soloRol('tecnico'), [
  body('banco').isIn(BANCOS).withMessage('Banco inválido'),
  body('tipoCuenta').isIn(TIPOS_CUENTA).withMessage('Tipo de cuenta inválido'),
  body('numeroCuenta').customSanitizer(soloDigitos).matches(/^\d{6,20}$/).withMessage('El número de cuenta debe tener entre 6 y 20 dígitos'),
  body('emailBanco').optional({ checkFalsy: true }).isEmail().withMessage('Email inválido'),
], async (req, res, next) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(422).json({ error: errors.array()[0].msg, errors: errors.array() });

    const { banco, tipoCuenta, numeroCuenta, emailBanco } = req.body;
    const t = await prisma.tecnico.update({
      where: { id: req.user.id },
      data: { banco, tipoCuenta, numeroCuenta: cifrar(numeroCuenta), emailBanco: emailBanco || null },
      select: { banco: true, tipoCuenta: true, numeroCuenta: true, emailBanco: true },
    });
    res.json({ message: 'Cuenta bancaria guardada', cuentaBancaria: cuentaParaApp(t) });
  } catch (err) { next(err); }
});

// PATCH /api/tecnicos/perfil
router.patch('/perfil', authenticate, soloRol('tecnico'), [
  body('nombre').optional().trim().notEmpty(),
  body('telefono').optional().customSanitizer(v => normalizarTelefono(v) || '').notEmpty().withMessage('Teléfono inválido. Ej: +56 9 1234 5678'),
  body('descripcion').optional().trim(),
  body('avatarUrl').optional({ nullable: true }).custom(v => v === null || esUrlFotoPropia(v)).withMessage('Foto inválida'),
], async (req, res, next) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(422).json({ error: errors.array()[0].msg, errors: errors.array() });

    // Los datos bancarios ya no se editan aquí (sin validar ni cifrar):
    // van por PUT /api/tecnicos/cuenta-bancaria
    const { nombre, telefono, descripcion, disponible, fcmToken, avatarUrl } = req.body;
    const data = {};
    if (nombre !== undefined) data.nombre = nombre;
    if (telefono !== undefined) data.telefono = telefono;
    if (avatarUrl !== undefined) data.avatarUrl = avatarUrl;
    if (descripcion !== undefined) data.descripcion = descripcion;
    if (disponible !== undefined) data.disponible = disponible;
    if (fcmToken !== undefined) data.fcmToken = fcmToken;

    const tecnico = await prisma.tecnico.update({
      where: { id: req.user.id },
      data,
      select: { id: true, nombre: true, disponible: true, telefono: true, avatarUrl: true },
    });
    res.json({ tecnico });
  } catch (err) { next(err); }
});

// PATCH /api/tecnicos/gps — Actualizar ubicación GPS
router.patch('/gps', authenticate, soloRol('tecnico'), [
  body('latitud').isFloat({ min: -90, max: 90 }),
  body('longitud').isFloat({ min: -180, max: 180 }),
], async (req, res, next) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(422).json({ errors: errors.array() });

    const { latitud, longitud, solicitudId } = req.body;

    await prisma.tecnico.update({
      where: { id: req.user.id },
      data: { latitud, longitud, ubicacionAt: new Date() },
    });

    // Emitir GPS en tiempo real al cliente si hay solicitud activa
    if (solicitudId) {
      req.io.to(`solicitud:${solicitudId}`).emit('tecnico:ubicacion', {
        tecnicoId: req.user.id,
        lat: latitud,
        lng: longitud,
        timestamp: new Date().toISOString(),
      });
    }

    res.json({ ok: true });
  } catch (err) { next(err); }
});

// GET /api/tecnicos/:id — Perfil público de un técnico
router.get('/:id', async (req, res, next) => {
  try {
    const tecnico = await prisma.tecnico.findUnique({
      where: { id: req.params.id },
      select: {
        id: true, nombre: true, avatarUrl: true,
        ratingPromedio: true, totalRatings: true,
        trabajosCompletados: true, secVerificado: true, plan: true,
        descripcion: true, rubros: { include: { rubro: true } },
        createdAt: true,
      },
    });
    if (!tecnico) throw new AppError('Técnico no encontrado', 404);
    res.json({ tecnico });
  } catch (err) { next(err); }
});

module.exports = router;
