const express = require('express');
const router = express.Router();
const { body } = require('express-validator');
const ctrl = require('../controllers/ticketsController');
const { authenticate } = require('../middlewares/authenticate');
const { soloRol } = require('../middlewares/soloRol');

// /api/soporte-tickets — clientes y técnicos escriben a soporte
router.use(authenticate, soloRol('usuario', 'tecnico'));

const mensaje = body('mensaje').trim().isLength({ min: 5, max: ctrl.MAX_TEXTO }).withMessage(`Escribe tu mensaje (entre 5 y ${ctrl.MAX_TEXTO} caracteres)`);

router.post('/', [
  body('asunto').isIn(ctrl.ASUNTOS).withMessage('Elige un asunto'),
  mensaje,
  body('solicitudId').optional({ checkFalsy: true }).isString(),
], ctrl.crear);

router.get('/', ctrl.misTickets);
router.get('/:id', ctrl.obtener);
router.post('/:id/mensajes', [mensaje], ctrl.escribir);
router.patch('/:id/cerrar', ctrl.cerrarPropio);

module.exports = router;
