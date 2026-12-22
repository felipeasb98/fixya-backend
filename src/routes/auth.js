const express = require('express');
const router = express.Router();
const { body } = require('express-validator');
const authController = require('../controllers/authController');
const { authenticate } = require('../middlewares/authenticate');
const { BANCOS, TIPOS_CUENTA, soloDigitos } = require('../utils/cuentas');
const { OPCIONES_EMAIL } = require('../utils/email');

const emailVal = body('email').isEmail().normalizeEmail(OPCIONES_EMAIL).withMessage('Email invalido');
const passVal = body('password').isLength({ min: 8 }).withMessage('Minimo 8 caracteres');

router.post('/registro/usuario', [
  body('nombre').trim().notEmpty().withMessage('Nombre requerido'),
  emailVal,
  passVal,
  body('telefono').trim().notEmpty().withMessage('Telefono requerido'),
], authController.registroUsuario);

router.post('/registro/tecnico', [
  body('nombre').trim().notEmpty(),
  emailVal,
  passVal,
  body('telefono').trim().notEmpty(),
  body('rut').trim().notEmpty().withMessage('RUT requerido'),
  body('rubros').isArray({ min: 1 }).withMessage('Selecciona al menos un rubro'),
  body('banco').isIn(BANCOS).withMessage('Selecciona tu banco'),
  body('tipoCuenta').isIn(TIPOS_CUENTA).withMessage('Selecciona el tipo de cuenta'),
  body('numeroCuenta').customSanitizer(soloDigitos).matches(/^\d{6,20}$/).withMessage('El número de cuenta debe tener entre 6 y 20 dígitos'),
], authController.registroTecnico);

router.post('/login', [
  emailVal,
  body('password').notEmpty().withMessage('Contrasena requerida'),
  body('rol').isIn(['usuario', 'tecnico']).withMessage('Rol invalido'),
], authController.login);

router.post('/olvide-password', [
  emailVal,
  body('rol').isIn(['usuario', 'tecnico']).withMessage('Rol invalido'),
], authController.olvidePassword);

router.post('/reset-password', [
  body('token').isString().isLength({ min: 64, max: 64 }).withMessage('Enlace invalido'),
  body('rol').isIn(['usuario', 'tecnico']).withMessage('Rol invalido'),
  passVal,
], authController.resetPassword);

router.post('/refresh', authController.refresh);
router.post('/logout', authenticate, authController.logout);
router.get('/me', authenticate, authController.me);

module.exports = router;
