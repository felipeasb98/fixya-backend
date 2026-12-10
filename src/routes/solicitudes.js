const express = require('express');
const router = express.Router();
const { body, query } = require('express-validator');
const ctrl = require('../controllers/solicitudesController');
const { authenticate } = require('../middlewares/authenticate');
const { soloRol } = require('../middlewares/soloRol');

router.post('/', authenticate, soloRol('usuario'), [
  body('trabajo').trim().notEmpty().withMessage('Tipo de trabajo requerido'),
  body('rubroId').notEmpty().withMessage('Rubro requerido'),
  body('moBase').isFloat({ min: 0 }),
  body('totalEstimado').isFloat({ min: 0 }),
], ctrl.crear);

router.get('/mis-solicitudes', authenticate, soloRol('usuario'), ctrl.misSolicitudes);
router.get('/disponibles', authenticate, soloRol('tecnico'), ctrl.disponibles);
router.get('/mis-trabajos', authenticate, soloRol('tecnico'), ctrl.misTrabajos);
router.get('/:id', authenticate, ctrl.obtener);
router.get('/:id/chat', authenticate, ctrl.chatHistorial);

router.post('/:id/elegir-tecnico', authenticate, soloRol('usuario'), [
  body('tecnicoId').notEmpty(),
], ctrl.elegirTecnico);

router.patch('/:id/en-camino', authenticate, soloRol('tecnico'), ctrl.enCamino);
router.patch('/:id/inicio-trabajo', authenticate, soloRol('tecnico'), ctrl.inicioTrabajo);
router.patch('/:id/cliente-ausente', authenticate, soloRol('tecnico'), ctrl.clienteAusente);
router.patch('/:id/trabajo-terminado', authenticate, soloRol('tecnico'), ctrl.trabajoTerminado);
router.patch('/:id/fotos-cierre', authenticate, soloRol('tecnico'), ctrl.actualizarFotosCierre);
router.patch('/:id/confirmar', authenticate, soloRol('usuario'), ctrl.confirmarTrabajo);

router.patch('/:id/confirmar-materiales', authenticate, soloRol('usuario'), ctrl.confirmarMateriales);
router.post('/:id/reportar-faltante', authenticate, soloRol('usuario'), [
  body('detalle').trim().notEmpty(),
], ctrl.reportarFaltante);

router.post('/:id/mod-tarifa', authenticate, soloRol('tecnico'), [
  body('moModificada').isFloat({ min: 0 }),
  body('motivoModTarifa').trim().notEmpty(),
], ctrl.solicitarModTarifa);

router.patch('/:id/resp-tarifa', authenticate, soloRol('usuario'), [
  body('decision').isIn(['aceptar', 'rechazar']),
], ctrl.responderModTarifa);

router.post('/:id/disputar', authenticate, soloRol('usuario'), [
  body('motivo').trim().notEmpty().withMessage('Motivo requerido'),
], ctrl.abrirDisputa);

router.post('/:id/disputar/responder', authenticate, soloRol('tecnico'), [
  body('respuesta').trim().notEmpty().withMessage('Respuesta requerida'),
], ctrl.responderDisputaTecnico);

// Soporte — protegido con x-admin-key, sin rol/login propio todavía
router.post('/:id/revisar-tarifa', [
  body('decision').isIn(['aprobar', 'rechazar']),
], ctrl.revisarModTarifa);

// Debug — crea un caso de prueba de ajuste de tarifa pendiente de revisión.
// Protegido con x-admin-key. Ver nota en el controller.
router.post('/_debug/crear-caso-mod-tarifa', ctrl.debugCrearCasoModTarifa);
router.post('/_debug/crear-caso-disputa', ctrl.debugCrearCasoDisputa);
router.delete('/_debug/:id', ctrl.debugEliminarSolicitud);

// Webhook entrante de la mesa de ayuda externa (hoy: Freshdesk) —
// protegido con x-admin-key. Ver services/ticketingProvider.js.
router.post('/webhook/soporte', [
  body('solicitud_id').notEmpty(),
  body('decision').isIn(['aprobar', 'rechazar']),
], ctrl.webhookSoporte);

router.get('/:id/cancelacion', authenticate, ctrl.vistaCancelacion);
router.patch('/:id/cancelar', authenticate, [
  body('motivo').trim().notEmpty(),
], ctrl.cancelar);

module.exports = router;
