const prisma = require('../lib/prisma');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const { validationResult } = require('express-validator');

const { generateTokens, verifyRefreshToken } = require('../utils/jwt');
const { olvidarSesion, emitidoAntes } = require('../utils/sesiones');
const { validarRut } = require('../utils/rut');
const { AppError } = require('../utils/AppError');
const { cifrar } = require('../utils/cifrado');
const { leerDocumento, nuevoDocumento, urlDocumento } = require('../utils/documentos');
const { fechaVencimientoSec } = require('../utils/sec');
const { normalizarTelefono } = require('../utils/helpers');
const { fechaDeMayorDeEdad } = require('../utils/edad');
const { enviarEmailResetPassword } = require('../services/emailService');

const MAX_INTENTOS_LOGIN = 5;
const RESET_TOKEN_TTL_MS = 60 * 60 * 1000;
// numeroCuenta: la cuenta bancaria del técnico no sale en el login (a la app solo llegan los
// últimos 4 dígitos, por GET /tecnicos/perfil); antes iba entera y quedaba en el navegador.
const CAMPOS_PRIVADOS = ['passwordHash', 'intentosFallidos', 'bloqueadoAt', 'resetTokenHash', 'resetTokenExp', 'sesionesDesde', 'fechaNacimiento', 'numeroCuenta', 'flowCustomerId', 'inhabilitadoMotivo', 'inhabilitarPendienteAt'];

const modeloPorRol = (rol) => (rol === 'usuario' ? prisma.usuario : prisma.tecnico);
const hashToken = (token) => crypto.createHash('sha256').update(token).digest('hex');

// Genera un token de un solo uso (en la BD solo queda su hash) y manda el
// email con el enlace. El enlace abre app.html, que detecta ?reset=.
async function generarYEnviarReset(rol, entidad, porBloqueo) {
  const token = crypto.randomBytes(32).toString('hex');
  await modeloPorRol(rol).update({
    where: { id: entidad.id },
    data: { resetTokenHash: hashToken(token), resetTokenExp: new Date(Date.now() + RESET_TOKEN_TTL_MS) },
  });

  const frontendUrl = process.env.FRONTEND_APP_URL || 'https://felipeasb98.github.io/fixya-app';
  const url = `${frontendUrl}/app.html?reset=${token}&rol=${rol}`;
  await enviarEmailResetPassword({ to: entidad.email, nombre: entidad.nombre, url, porBloqueo });
}

exports.registroUsuario = async (req, res, next) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(422).json({ errors: errors.array() });

    const { nombre, email, password, telefono, rut } = req.body;
    const fechaNacimiento = fechaDeMayorDeEdad(req.body.fechaNacimiento);
    const existe = await prisma.usuario.findUnique({ where: { email } });
    if (existe) throw new AppError('Este email ya esta registrado', 409);
    if (rut && !validarRut(rut)) throw new AppError('RUT invalido', 422);

    const passwordHash = await bcrypt.hash(password, 12);
    const usuario = await prisma.usuario.create({
      // Mismo formato que al editarlo en el perfil (+56…); si no se reconoce, tal cual
      data: { nombre, email, telefono: normalizarTelefono(telefono) || telefono, passwordHash, rut: rut || null, fechaNacimiento },
      select: { id: true, nombre: true, email: true, telefono: true, createdAt: true },
    });

    const tokens = generateTokens({ id: usuario.id, rol: 'usuario' });
    res.status(201).json({ message: 'Cuenta creada', usuario, ...tokens });
  } catch (err) { next(err); }
};

exports.registroTecnico = async (req, res, next) => {
  try {
    const errors = validationResult(req);
    // `error` con el primer mensaje: la app lo muestra tal cual (antes solo
    // llegaba `errors` y el técnico veía "Error en la solicitud")
    if (!errors.isEmpty()) return res.status(422).json({ error: errors.array()[0].msg, errors: errors.array() });

    const { nombre, email, password, telefono, rut, rubros, banco, tipoCuenta, numeroCuenta, emailBanco, descripcion } = req.body;
    const fechaNacimiento = fechaDeMayorDeEdad(req.body.fechaNacimiento);

    const existeEmail = await prisma.tecnico.findUnique({ where: { email } });
    if (existeEmail) throw new AppError('Este email ya esta registrado', 409);
    const existeRut = await prisma.tecnico.findUnique({ where: { rut } });
    if (existeRut) throw new AppError('Este RUT ya esta registrado', 409);
    if (!validarRut(rut)) throw new AppError('RUT invalido', 422);

    const rubrosDB = await prisma.rubro.findMany({ where: { nombre: { in: rubros }, activo: true } });
    if (rubrosDB.length !== rubros.length) throw new AppError('Uno o mas rubros no son validos', 422);

    // Cédula obligatoria, una foto de cada lado (soporte lee su código QR); certificado
    // SEC opcional, con su vencimiento
    const { cedulaDocs, secDoc, secVencimiento } = req.body;
    if (!Array.isArray(cedulaDocs) || cedulaDocs.length !== 2) {
      throw new AppError('Sube las fotos de los dos lados de tu cédula', 422);
    }
    const lados = cedulaDocs.map(d => leerDocumento(d, 'tu cédula'));
    if (lados.some(d => d.mime === 'application/pdf')) {
      throw new AppError('La cédula debe ser una foto (JPG o PNG), no un PDF', 422);
    }
    if (lados[0].datos.equals(lados[1].datos)) {
      throw new AppError('Subiste la misma foto dos veces: falta el otro lado de la cédula', 422);
    }
    const id = crypto.randomUUID();
    const documentos = lados.map(d => nuevoDocumento(d, 'cedula', id));
    let sec = {};
    if (secDoc) {
      const doc = nuevoDocumento(leerDocumento(secDoc, 'tu certificado SEC'), 'sec_registro', id);
      documentos.push(doc);
      sec = {
        secDocUrl: urlDocumento(doc.id), secVencimiento: fechaVencimientoSec(secVencimiento),
        secCertificado: true, secEstado: 'pendiente',
      };
    }

    const passwordHash = await bcrypt.hash(password, 12);
    // Juntos: no queda una cuenta sin sus documentos ni documentos sin cuenta
    const [tecnico] = await prisma.$transaction([
      prisma.tecnico.create({
        data: {
          id, nombre, email, telefono: normalizarTelefono(telefono) || telefono, passwordHash, rut, fechaNacimiento,
          banco, tipoCuenta, numeroCuenta: cifrar(numeroCuenta), emailBanco, descripcion,
          activo: false, ...sec,
          rubros: { create: rubrosDB.map(r => ({ rubroId: r.id })) },
        },
        select: { id: true, nombre: true, email: true, activo: true, createdAt: true },
      }),
      prisma.foto.createMany({ data: documentos }),
    ]);

    res.status(201).json({ message: 'Solicitud enviada. FixYa verificara tus datos en 24-48 horas.', tecnico });
  } catch (err) { next(err); }
};

exports.login = async (req, res, next) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(422).json({ errors: errors.array() });

    const { email, password, rol, fcmToken } = req.body;
    let entidad;

    if (rol === 'usuario') {
      entidad = await prisma.usuario.findUnique({ where: { email } });
    } else {
      entidad = await prisma.tecnico.findUnique({ where: { email } });
      if (entidad && entidad.eliminadoAt) entidad = null; // cuenta eliminada: como si no existiera
      // Un inhabilitado sí puede ingresar (no puede ponerse disponible ni tomar trabajos)
      if (entidad && !entidad.activo) throw new AppError('Tu cuenta esta pendiente de verificacion.', 403);
    }

    if (!entidad) throw new AppError('Credenciales incorrectas', 401);

    const model = modeloPorRol(rol);
    const MSG_BLOQUEADA = 'Tu cuenta está bloqueada por demasiados intentos fallidos. Te enviamos un email para crear una nueva contraseña.';
    if (entidad.bloqueadoAt) throw new AppError(MSG_BLOQUEADA, 423);

    const passwordOk = await bcrypt.compare(password, entidad.passwordHash);
    if (!passwordOk) {
      const act = await model.update({
        where: { id: entidad.id },
        data: { intentosFallidos: { increment: 1 } },
      });
      if (act.intentosFallidos >= MAX_INTENTOS_LOGIN) {
        await model.update({ where: { id: entidad.id }, data: { bloqueadoAt: new Date() } });
        try {
          await generarYEnviarReset(rol, entidad, true);
        } catch (e) {
          console.error('[login] No se pudo enviar el email de reset:', e.message);
        }
        throw new AppError(MSG_BLOQUEADA, 423);
      }
      throw new AppError('Credenciales incorrectas', 401);
    }

    const data = {};
    if (entidad.intentosFallidos > 0) data.intentosFallidos = 0;
    if (fcmToken) data.fcmToken = fcmToken;
    if (Object.keys(data).length) await model.update({ where: { id: entidad.id }, data });

    const tokens = generateTokens({ id: entidad.id, rol });
    const perfil = { ...entidad };
    CAMPOS_PRIVADOS.forEach(c => delete perfil[c]);
    if (rol === 'tecnico') {
      perfil.disponible = !perfil.pausadoAt && !perfil.inhabilitadoAt;
      delete perfil.pausadoAt;
      delete perfil.inhabilitadoAt;
    }
    res.json({ message: 'Login exitoso', rol, perfil, ...tokens });
  } catch (err) { next(err); }
};

// Siempre responde lo mismo, exista o no la cuenta — así no se puede
// usar este endpoint para averiguar qué emails están registrados.
exports.olvidePassword = async (req, res, next) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(422).json({ errors: errors.array() });

    const { email, rol } = req.body;
    const entidad = await modeloPorRol(rol).findUnique({ where: { email } });
    if (entidad) {
      try {
        await generarYEnviarReset(rol, entidad, false);
      } catch (e) {
        console.error('[olvidePassword] No se pudo enviar el email de reset:', e.message);
      }
    }

    res.json({ message: 'Si el email está registrado, te enviamos un enlace para crear una nueva contraseña.' });
  } catch (err) { next(err); }
};

exports.resetPassword = async (req, res, next) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(422).json({ errors: errors.array() });

    const { token, rol, password } = req.body;
    const model = modeloPorRol(rol);
    const entidad = await model.findFirst({
      where: { resetTokenHash: hashToken(token), resetTokenExp: { gt: new Date() } },
    });
    if (!entidad) throw new AppError('El enlace es inválido o ya venció. Solicita uno nuevo.', 400);

    await model.update({
      where: { id: entidad.id },
      data: {
        passwordHash: await bcrypt.hash(password, 12),
        intentosFallidos: 0,
        bloqueadoAt: null,
        resetTokenHash: null,
        resetTokenExp: null,
        // Cierra las sesiones abiertas (otro teléfono, o quien tuviera la sesión sin permiso)
        sesionesDesde: new Date(),
        fcmToken: null,
      },
    });
    const rolSesion = rol === 'usuario' ? 'usuario' : 'tecnico';
    olvidarSesion(rolSesion, entidad.id);
    req.io?.in(rolSesion + ':' + entidad.id).disconnectSockets(true);

    res.json({ message: 'Contraseña actualizada. Ya puedes iniciar sesión.' });
  } catch (err) { next(err); }
};

// Vuelve a mirar la cuenta antes de renovar la sesión. El refresh dura 90 días y se
// renueva solo: sin esto, una cuenta de soporte desactivada (o a la que se le quitó el
// admin) seguía entrando para siempre, porque esAdmin viajaba en el token sin consultarse.
async function payloadVigente(p, emitidoEn) {
  if (p.rol === 'soporte') {
    const c = await prisma.soporte.findUnique({ where: { id: p.id }, select: { activo: true, esAdmin: true, nombre: true } });
    return c && c.activo ? { id: p.id, rol: 'soporte', esAdmin: c.esAdmin, nombre: c.nombre } : null;
  }
  if (p.rol === 'tecnico') {
    const t = await prisma.tecnico.findUnique({ where: { id: p.id }, select: { activo: true, sesionesDesde: true } });
    return t && t.activo && !emitidoAntes(emitidoEn, t.sesionesDesde) ? p : null;
  }
  if (p.rol === 'usuario') {
    const u = await prisma.usuario.findUnique({ where: { id: p.id }, select: { sesionesDesde: true } });
    return u && !emitidoAntes(emitidoEn, u.sesionesDesde) ? p : null;
  }
  return null;
}

exports.refresh = async (req, res, next) => {
  let payload, emitidoEn;
  try {
    const { refreshToken } = req.body;
    if (!refreshToken) throw new AppError('Refresh token requerido', 400);
    const { iat, exp, ...rest } = verifyRefreshToken(refreshToken);
    payload = rest;
    emitidoEn = iat;
  } catch (err) { return next(new AppError('Refresh token invalido o expirado', 401)); }

  try {
    // Un fallo de la base no es una sesión inválida: sale como 500 y la app conserva la sesión
    const vigente = await payloadVigente(payload, emitidoEn);
    if (!vigente) return next(new AppError('Refresh token invalido o expirado', 401));
    res.json(generateTokens(vigente));
  } catch (err) { next(err); }
};

exports.logout = async (req, res, next) => {
  try {
    // Las cuentas de soporte no tienen token de avisos: no hay nada que borrar
    if (req.user.rol === 'soporte') return res.json({ message: 'Sesion cerrada' });
    const model = req.user.rol === 'usuario' ? prisma.usuario : prisma.tecnico;
    await model.update({ where: { id: req.user.id }, data: { fcmToken: null } });
    res.json({ message: 'Sesion cerrada' });
  } catch (err) { next(err); }
};

exports.me = async (req, res, next) => {
  try {
    const { id, rol } = req.user;
    let perfil;
    if (rol === 'usuario') {
      perfil = await prisma.usuario.findUnique({
        where: { id },
        select: { id: true, nombre: true, email: true, telefono: true, avatarUrl: true, emailVerificado: true, createdAt: true },
      });
    } else {
      perfil = await prisma.tecnico.findUnique({
        where: { id },
        select: {
          id: true, nombre: true, email: true, telefono: true, avatarUrl: true,
          activo: true, pausadoAt: true, inhabilitadoAt: true, ratingPromedio: true, totalRatings: true,
          trabajosCompletados: true, comisionPct: true, plan: true,
          secCertificado: true, secVerificado: true,
          rubros: { include: { rubro: true } }, createdAt: true,
        },
      });
      if (perfil) {
        const { pausadoAt, inhabilitadoAt, ...resto } = perfil;
        perfil = { ...resto, disponible: !pausadoAt && !inhabilitadoAt };
      }
    }
    if (!perfil) throw new AppError('Usuario no encontrado', 404);
    res.json({ rol, perfil });
  } catch (err) { next(err); }
};
