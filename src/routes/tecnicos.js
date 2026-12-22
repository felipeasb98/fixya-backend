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
const { estadoSec, fechaVencimientoSec } = require('../utils/sec');
const { estadoSancion, MSJ_INHABILITADO } = require('../utils/sanciones');
const { BANCOS, TIPOS_CUENTA, soloDigitos } = require('../utils/cuentas');
const { esTrabajoDe } = require('../services/socketService');
const { avisarTrabajosSinAsignar } = require('../services/notificacionService');

// Cuenta bancaria para la app: nunca el número completo, solo los últimos 4
function cuentaParaApp({ banco, tipoCuenta, numeroCuenta, emailBanco }) {
  if (!numeroCuenta) return null;
  let ultimos4 = null;
  try { ultimos4 = descifrar(numeroCuenta).slice(-4); } catch { /* clave distinta: no mostrar */ }
  return { banco, tipoCuenta, ultimos4, emailBanco };
}

// GET /api/tecnicos/sancion — Fallas y suspensión vigentes (se muestran en su inicio)
router.get('/sancion', authenticate, soloRol('tecnico'), async (req, res, next) => {
  try {
    res.json(await estadoSancion(req.user.id));
  } catch (err) { next(err); }
});

// GET /api/tecnicos/perfil — Perfil propio del técnico
router.get('/perfil', authenticate, soloRol('tecnico'), async (req, res, next) => {
  try {
    const t = await prisma.tecnico.findUnique({
      where: { id: req.user.id },
      select: {
        id: true, nombre: true, email: true, telefono: true, avatarUrl: true, rut: true,
        activo: true, pausadoAt: true, inhabilitadoAt: true, ratingPromedio: true, totalRatings: true,
        trabajosCompletados: true, comisionPct: true, plan: true,
        secCertificado: true, secVerificado: true, secVencimiento: true,
        secDocUrl: true, secEstado: true, secNumero: true, secMotivoRechazo: true, secRevisadoAt: true,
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

    const { banco, tipoCuenta, numeroCuenta, emailBanco, secDocUrl, secEstado, secNumero, secMotivoRechazo, secRevisadoAt, pausadoAt, inhabilitadoAt, ...resto } = t;
    res.json({
      tecnico: {
        ...resto,
        disponible: !pausadoAt && !inhabilitadoAt,
        cuentaBancaria: cuentaParaApp({ banco, tipoCuenta, numeroCuenta, emailBanco }),
        sec: estadoSec({ secDocUrl, secEstado, secNumero, secMotivoRechazo, secRevisadoAt, secVerificado: t.secVerificado, secVencimiento: t.secVencimiento }),
      },
    });
  } catch (err) { next(err); }
});

// POST /api/tecnicos/sec — Enviar el certificado SEC a revisión de soporte
router.post('/sec', authenticate, soloRol('tecnico'), [
  body('docUrl').custom(esUrlFotoPropia).withMessage('Sube primero la foto del certificado'),
  body('vencimiento').isISO8601({ strict: true }).withMessage('Indica la fecha de vencimiento del certificado'),
  body('numero').optional({ checkFalsy: true }).trim().isLength({ max: 40 }).withMessage('Número demasiado largo'),
], async (req, res, next) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(422).json({ error: errors.array()[0].msg, errors: errors.array() });

    const ahora = new Date();
    const venc = fechaVencimientoSec(req.body.vencimiento, ahora);

    const actual = await prisma.tecnico.findUnique({ where: { id: req.user.id }, select: { secEstado: true, secVerificado: true, secVencimiento: true } });
    if (actual && actual.secEstado === 'pendiente') throw new AppError('Ya tienes un certificado en revisión', 409);
    // Con una certificación aprobada y vigente solo se renueva si vence en menos de 30 días:
    // enviar otra antes reemplazaría la fecha aprobada por una sin revisar
    if (actual && actual.secVerificado && actual.secVencimiento && actual.secVencimiento.getTime() - ahora.getTime() > 30 * 24 * 3600 * 1000) {
      throw new AppError('Tu certificación SEC sigue vigente. Podrás renovarla cuando falten menos de 30 días.', 409);
    }

    // Mientras se revisa, no queda habilitado: secVerificado pasa a false
    const t = await prisma.tecnico.update({
      where: { id: req.user.id },
      data: {
        secDocUrl: req.body.docUrl, secVencimiento: venc, secNumero: req.body.numero || null,
        secCertificado: true, secVerificado: false, secEstado: 'pendiente',
        secMotivoRechazo: null, secRevisadoPorNombre: null, secRevisadoAt: null,
      },
      select: { secDocUrl: true, secEstado: true, secNumero: true, secMotivoRechazo: true, secRevisadoAt: true, secVerificado: true, secVencimiento: true },
    });
    res.status(201).json({ message: 'Certificado enviado. Un agente de FixYa lo revisará.', sec: estadoSec(t) });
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
  body('descripcion').optional().trim().isLength({ max: 500 }).withMessage('La descripción es demasiado larga (máximo 500 caracteres)'),
  body('avatarUrl').optional({ nullable: true }).custom(v => v === null || esUrlFotoPropia(v)).withMessage('Foto inválida'),
  body('disponible').optional().isBoolean({ strict: true }).withMessage('Disponibilidad inválida'),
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
    if (disponible !== undefined) data.pausadoAt = disponible ? null : new Date();
    if (fcmToken !== undefined) data.fcmToken = fcmToken;

    // ¿Está volviendo a estar disponible? Se mira antes de cambiarlo
    const antes = disponible === true ? await prisma.tecnico.findUnique({
      where: { id: req.user.id }, select: { pausadoAt: true, inhabilitadoAt: true },
    }) : null;
    // Inhabilitado puede entrar a su cuenta, pero no ponerse disponible
    if (antes?.inhabilitadoAt) throw new AppError(MSJ_INHABILITADO, 409);
    const volvio = !!antes?.pausadoAt;

    const { pausadoAt, inhabilitadoAt, ...tecnico } = await prisma.tecnico.update({
      where: { id: req.user.id },
      data,
      select: { id: true, nombre: true, pausadoAt: true, inhabilitadoAt: true, telefono: true, avatarUrl: true },
    });
    // Los pedidos que siguen sin asignar quedan en sus avisos. Si falla, igual queda disponible
    if (volvio) await avisarTrabajosSinAsignar(req.user.id).catch(err => console.error('[Avisos]', err.message));
    res.json({ tecnico: { ...tecnico, disponible: !pausadoAt && !inhabilitadoAt } });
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

    // Emitir GPS en tiempo real al cliente si hay solicitud activa. Solo a un pedido que
    // tiene asignado: antes cualquier técnico podía mandar posiciones a la sala de otro cliente.
    if (typeof solicitudId === 'string' && solicitudId && await esTrabajoDe(null, req.user.id, solicitudId)) {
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

// GET /api/tecnicos/:id — Perfil de un técnico (solo con sesión; un técnico inhabilitado,
// eliminado o con el registro pendiente no tiene perfil)
router.get('/:id', authenticate, async (req, res, next) => {
  try {
    const tecnico = await prisma.tecnico.findFirst({
      where: { id: req.params.id, activo: true, inhabilitadoAt: null, eliminadoAt: null },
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
