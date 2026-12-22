const express = require('express');
const router = express.Router();
const { body } = require('express-validator');
const soporteController = require('../controllers/soporteController');
const ticketsController = require('../controllers/ticketsController');
const { authenticate } = require('../middlewares/authenticate');
const { soloRol } = require('../middlewares/soloRol');
const { AppError } = require('../utils/AppError');
const { OPCIONES_EMAIL } = require('../utils/email');
const prisma = require('../lib/prisma');

function soloAdmin(req, _res, next) {
  if (!req.user?.esAdmin) return next(new AppError('Solo accesible para administradores', 403));
  next();
}

const emailVal = body('email').isEmail().normalizeEmail(OPCIONES_EMAIL).withMessage('Email invalido');
const passVal = body('password').isLength({ min: 8 }).withMessage('Minimo 8 caracteres');

router.post('/login', [
  emailVal,
  body('password').notEmpty().withMessage('Contrasena requerida'),
], soporteController.login);

router.post('/_bootstrap_admin', soporteController.bootstrapAdmin);
router.post('/_desbloquear', soporteController.desbloquearEmergencia);

// El token dura días y lleva esAdmin: sin esto, desactivar una cuenta o quitarle el admin
// no hacía efecto hasta que venciera. Se lee de la base en cada llamada (el panel es de
// poco tráfico) y esAdmin / nombre salen de ahí, no del token.
async function cuentaVigente(req, _res, next) {
  try {
    const c = await prisma.soporte.findUnique({ where: { id: req.user.id }, select: { activo: true, esAdmin: true, nombre: true } });
    if (!c || !c.activo) return next(new AppError('Tu cuenta de soporte está desactivada', 401));
    req.user.esAdmin = c.esAdmin;
    req.user.nombre = c.nombre;
    next();
  } catch (err) { next(err); }
}

router.use(authenticate, soloRol('soporte'), cuentaVigente);

router.get('/dashboard', soporteController.dashboard);

router.get('/tarifas', soporteController.listarTarifas);
router.patch('/tarifas/:id/decidir', [
  body('decision').isIn(['aprobar', 'rechazar']).withMessage('decision debe ser aprobar o rechazar'),
], soporteController.decidirTarifa);

router.get('/disputas', soporteController.listarDisputas);
router.patch('/disputas/:id/resolver', [
  body('resolucion').isIn(['liberar', 'reembolso_total', 'reembolso_parcial']).withMessage('resolución inválida'),
  body('montoReembolso').optional().isFloat({ min: 1 }),
], soporteController.resolverDisputa);

// Consultas de clientes y técnicos (mensajes dentro de la app)
// Pagos liberados por transferir al técnico (solo administradores: son datos de plata)
router.get('/transferencias', soloAdmin, soporteController.listarTransferencias);
router.patch('/transferencias', soloAdmin, [
  body('pagoIds').isArray({ min: 1, max: 100 }).withMessage('Indica los pagos'),
  body('pagoIds.*').isString(),
  body('referencia').optional().isString().isLength({ max: 100 }),
], soporteController.marcarTransferidos);

router.get('/tickets', ticketsController.soporteListar);
router.get('/tickets/:id', ticketsController.soporteObtener);
router.post('/tickets/:id/responder', [
  body('mensaje').trim().isLength({ min: 2, max: ticketsController.MAX_TEXTO }).withMessage('Escribe la respuesta'),
], ticketsController.soporteResponder);
router.patch('/tickets/:id/cerrar', ticketsController.soporteCerrar);

// Certificaciones SEC de técnicos
router.get('/sec', soporteController.listarSec);
router.patch('/sec/:id/decidir', [
  body('decision').isIn(['aprobar', 'rechazar']).withMessage('decision debe ser aprobar o rechazar'),
], soporteController.decidirSec);

router.get('/cancelaciones', soporteController.listarCancelaciones);
// Sanciones a técnicos: decide un administrador y queda el motivo
router.patch('/sanciones/:tecnicoId', soloAdmin, [
  body('accion').isIn(['suspender', 'sin_sancion', 'levantar']).withMessage('Acción inválida'),
  body('dias').if(body('accion').equals('suspender')).isIn(['2', '7', '30']).withMessage('Elige 2, 7 o 30 días'),
  body('nota').trim().isLength({ min: 5, max: 300 }).withMessage('Escribe el motivo (mínimo 5 letras)'),
], soporteController.decidirSancion);

router.get('/solicitudes', soporteController.listarSolicitudes);
router.get('/solicitudes/:id', soporteController.obtenerSolicitud);

router.get('/documentos/:id', soporteController.verDocumento);
router.get('/tecnicos', soporteController.listarTecnicos);
router.get('/tecnicos/:id/cuenta', soloAdmin, soporteController.verCuentaTecnico);
router.patch('/tecnicos/:id/aprobar', soloAdmin, soporteController.aprobarTecnico);
// Inhabilitar, habilitar y eliminar técnicos (el impacto se consulta antes para avisar)
router.get('/tecnicos/:id/impacto', soloAdmin, soporteController.impactoTecnico);
router.patch('/tecnicos/:id/inhabilitar', soloAdmin, [
  body('motivo').trim().isLength({ min: 5, max: 300 }).withMessage('Escribe el motivo (mínimo 5 letras)'),
], soporteController.inhabilitarTecnico);
router.patch('/tecnicos/:id/habilitar', soloAdmin, soporteController.habilitarTecnico);
router.delete('/tecnicos/:id', soloAdmin, soporteController.eliminarTecnico);
router.get('/usuarios', soporteController.listarUsuarios);

router.get('/cuentas', soloAdmin, soporteController.listarCuentas);
router.post('/cuentas', soloAdmin, [
  body('nombre').trim().notEmpty().withMessage('Nombre requerido'),
  emailVal,
  passVal,
], soporteController.crearCuenta);
router.patch('/cuentas/:id', soloAdmin, soporteController.actualizarCuenta);
router.delete('/cuentas/:id', soloAdmin, soporteController.eliminarCuenta);
router.patch('/cuentas/:id/desbloquear', soloAdmin, soporteController.desbloquearCuenta);

module.exports = router;
