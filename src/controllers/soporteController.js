const prisma = require('../lib/prisma');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const { validationResult } = require('express-validator');

const { generateTokens } = require('../utils/jwt');
const { AppError } = require('../utils/AppError');
const { descifrar } = require('../utils/cifrado');
const { TIPOS_PRIVADOS } = require('../utils/documentos');
const { tipoCancelacion, posibleArreglo, resumenPorTecnico } = require('../utils/cancelacion');
const { VIGENTE_DESDE, esFalla } = require('../utils/sanciones');
const { decidirSancion } = require('../services/sancionesService');
const { notificarTecnico, avisarTrabajosSinAsignar } = require('../services/notificacionService');
const { enviarEmailRegistroAprobado } = require('../services/emailService');
const { olvidarSesion } = require('../utils/sesiones');
const { aplicarDecisionTarifa, aplicarResolucionDisputa } = require('./solicitudesController');

const MAX_INTENTOS_LOGIN = 5;
const MSG_SOPORTE_BLOQUEADA = 'Tu cuenta de soporte está bloqueada por demasiados intentos fallidos. Pide a un administrador que la desbloquee.';

// ─────────────────────────────────────────────
// Bootstrap — crea la primera cuenta admin (chicken/egg:
// no hay self-registro y crearCuenta ya requiere un admin
// existente). Protegido con la misma ADMIN_KEY compartida
// que revisarModTarifa. Uso manual único vía curl/Railway.
// ─────────────────────────────────────────────
exports.bootstrapAdmin = async (req, res, next) => {
  try {
    const adminKey = req.headers['x-admin-key'];
    if (!adminKey || !process.env.ADMIN_KEY || adminKey !== process.env.ADMIN_KEY) {
      throw new AppError('No autorizado', 403);
    }

    const { nombre, email, password } = req.body;
    if (!nombre || !email || !password) throw new AppError('nombre, email y password son requeridos', 422);

    const existe = await prisma.soporte.findUnique({ where: { email } });
    if (existe) throw new AppError('Este email ya está registrado', 409);

    const passwordHash = await bcrypt.hash(password, 12);
    const cuenta = await prisma.soporte.create({
      data: { nombre, email, passwordHash, esAdmin: true },
      select: { id: true, nombre: true, email: true, esAdmin: true, activo: true, createdAt: true },
    });

    res.status(201).json({ message: 'Cuenta admin creada', cuenta });
  } catch (err) { next(err); }
};

// ─────────────────────────────────────────────
// Login de soporte
// ─────────────────────────────────────────────
exports.login = async (req, res, next) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(422).json({ errors: errors.array() });

    const { email, password } = req.body;
    const cuenta = await prisma.soporte.findUnique({ where: { email } });
    if (!cuenta || !cuenta.activo) throw new AppError('Credenciales incorrectas', 401);
    if (cuenta.bloqueadoAt) throw new AppError(MSG_SOPORTE_BLOQUEADA, 423);

    const passwordOk = await bcrypt.compare(password, cuenta.passwordHash);
    if (!passwordOk) {
      const act = await prisma.soporte.update({
        where: { id: cuenta.id },
        data: { intentosFallidos: { increment: 1 } },
      });
      if (act.intentosFallidos >= MAX_INTENTOS_LOGIN) {
        await prisma.soporte.update({ where: { id: cuenta.id }, data: { bloqueadoAt: new Date() } });
        throw new AppError(MSG_SOPORTE_BLOQUEADA, 423);
      }
      throw new AppError('Credenciales incorrectas', 401);
    }
    if (cuenta.intentosFallidos > 0) {
      await prisma.soporte.update({ where: { id: cuenta.id }, data: { intentosFallidos: 0 } });
    }

    const tokens = generateTokens({ id: cuenta.id, rol: 'soporte', esAdmin: cuenta.esAdmin, nombre: cuenta.nombre });
    res.json({
      message: 'Login exitoso',
      perfil: { id: cuenta.id, nombre: cuenta.nombre, email: cuenta.email, esAdmin: cuenta.esAdmin },
      ...tokens,
    });
  } catch (err) { next(err); }
};

// ─────────────────────────────────────────────
// Cuentas de soporte (solo admin)
// ─────────────────────────────────────────────
exports.crearCuenta = async (req, res, next) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(422).json({ errors: errors.array() });

    const { nombre, email, password, esAdmin } = req.body;
    const existe = await prisma.soporte.findUnique({ where: { email } });
    if (existe) throw new AppError('Este email ya está registrado', 409);

    const passwordHash = await bcrypt.hash(password, 12);
    const cuenta = await prisma.soporte.create({
      data: { nombre, email, passwordHash, esAdmin: !!esAdmin },
      select: { id: true, nombre: true, email: true, esAdmin: true, activo: true, createdAt: true },
    });

    res.status(201).json({ message: 'Cuenta creada', cuenta });
  } catch (err) { next(err); }
};

exports.listarCuentas = async (_req, res, next) => {
  try {
    const cuentas = await prisma.soporte.findMany({
      orderBy: { createdAt: 'asc' },
      select: { id: true, nombre: true, email: true, esAdmin: true, activo: true, bloqueadoAt: true, createdAt: true },
    });
    res.json({ cuentas });
  } catch (err) { next(err); }
};

exports.desbloquearCuenta = async (req, res, next) => {
  try {
    const cuenta = await prisma.soporte.update({
      where: { id: req.params.id },
      data: { intentosFallidos: 0, bloqueadoAt: null },
      select: { id: true, nombre: true, email: true, bloqueadoAt: true },
    });
    res.json({ message: 'Cuenta desbloqueada', cuenta });
  } catch (err) { next(err); }
};

// Desbloqueo de emergencia, para cuando el bloqueado es el único admin
// (nadie más puede entrar al panel a desbloquearlo). Mismo patrón que
// bootstrapAdmin: protegido con ADMIN_KEY, uso manual vía PowerShell.
exports.desbloquearEmergencia = async (req, res, next) => {
  try {
    const adminKey = req.headers['x-admin-key'];
    if (!adminKey || !process.env.ADMIN_KEY || adminKey !== process.env.ADMIN_KEY) {
      throw new AppError('No autorizado', 403);
    }
    const { email } = req.body;
    if (!email) throw new AppError('email es requerido', 422);

    const existe = await prisma.soporte.findUnique({ where: { email } });
    if (!existe) throw new AppError('Cuenta de soporte no encontrada', 404);

    await prisma.soporte.update({ where: { email }, data: { intentosFallidos: 0, bloqueadoAt: null } });
    res.json({ message: 'Cuenta desbloqueada', email });
  } catch (err) { next(err); }
};

exports.actualizarCuenta = async (req, res, next) => {
  try {
    const { activo, esAdmin } = req.body;
    if (req.params.id === req.user.id) {
      throw new AppError('No puedes modificar tu propia cuenta desde aquí', 409);
    }
    const data = {};
    if (typeof activo === 'boolean') data.activo = activo;
    if (typeof esAdmin === 'boolean') data.esAdmin = esAdmin;

    const cuenta = await prisma.soporte.update({
      where: { id: req.params.id },
      data,
      select: { id: true, nombre: true, email: true, esAdmin: true, activo: true },
    });
    res.json({ message: 'Cuenta actualizada', cuenta });
  } catch (err) { next(err); }
};

// Eliminar una cuenta de soporte. Antes hay que desactivarla (así no se borra por error a quien
// está trabajando), y no se puede eliminar la propia. Lo que esa persona ya resolvió guarda su
// nombre en cada registro, así que el historial no cambia.
exports.eliminarCuenta = async (req, res, next) => {
  try {
    if (req.params.id === req.user.id) throw new AppError('No puedes eliminar tu propia cuenta', 409);
    const c = await prisma.soporte.findUnique({
      where: { id: req.params.id }, select: { id: true, activo: true },
    });
    if (!c) throw new AppError('Cuenta no encontrada', 404);
    if (c.activo) throw new AppError('Desactiva la cuenta antes de eliminarla', 409);

    await prisma.soporte.delete({ where: { id: c.id } });
    console.log(`[AUDIT] soporte ${req.user.id} eliminó la cuenta de soporte ${c.id}`);
    res.json({ message: 'Cuenta eliminada' });
  } catch (err) { next(err); }
};

// ─────────────────────────────────────────────
// Ajustes de tarifa — cola pendiente + resueltos
// ─────────────────────────────────────────────
exports.listarTarifas = async (req, res, next) => {
  try {
    const { estado } = req.query; // 'pendiente_revision' | 'resueltos' | undefined (todos)
    const where = {};
    if (estado === 'pendiente_revision') {
      where.modTarifaEstado = 'pendiente_revision';
      // Un agente (no admin) solo ve los casos asignados a él.
      if (!req.user.esAdmin) where.asignadoAId = req.user.id;
    } else if (estado === 'resueltos') {
      // 'aceptada' y 'anulada' incluidas: antes un caso aprobado desaparecía al aceptarlo el cliente
      where.modTarifaEstado = { in: ['pendiente', 'aceptada', 'rechazada', 'anulada'] };
      where.tarifaDecididoAt = { not: null };
      // Un agente (no admin) solo ve las que él mismo decidió.
      if (!req.user.esAdmin) where.tarifaDecididoPorId = req.user.id;
    }

    const solicitudes = await prisma.solicitud.findMany({
      where: { ...where, motivoModTarifa: { not: null } },
      orderBy: { updatedAt: 'desc' },
      take: 100,
      include: {
        usuario: { select: { nombre: true } },
        tecnico: { select: { nombre: true, comisionPct: true } },
        rubro: { select: { nombre: true, emoji: true } },
      },
    });

    res.json({ solicitudes });
  } catch (err) { next(err); }
};

exports.decidirTarifa = async (req, res, next) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(422).json({ errors: errors.array() });

    if (!req.user.esAdmin) {
      const solicitud = await prisma.solicitud.findUnique({ where: { id: req.params.id }, select: { asignadoAId: true } });
      if (!solicitud) throw new AppError('Solicitud no encontrada', 404);
      if (solicitud.asignadoAId !== req.user.id) throw new AppError('Este caso está asignado a otro agente', 403);
    }

    const resultado = await aplicarDecisionTarifa(
      req.io,
      req.params.id,
      req.body.decision,
      { id: req.user.id, nombre: req.user.nombre },
    );
    res.json(resultado);
  } catch (err) { next(err); }
};

// ─────────────────────────────────────────────
// Disputas (trabajo mal ejecutado) — cola abierta + resueltas
// ─────────────────────────────────────────────
exports.listarDisputas = async (req, res, next) => {
  try {
    const { estado } = req.query; // 'abierta' | 'resueltas' | undefined (todas)
    const where = {};
    if (estado === 'abierta') {
      where.disputaEstado = 'abierta';
      if (!req.user.esAdmin) where.disputaAsignadoAId = req.user.id;
    } else if (estado === 'resueltas') {
      where.disputaEstado = 'resuelta';
      if (!req.user.esAdmin) where.disputaDecididoPorId = req.user.id;
    }

    const solicitudes = await prisma.solicitud.findMany({
      where: { ...where, disputaMotivo: { not: null } },
      orderBy: { updatedAt: 'desc' },
      take: 100,
      include: {
        usuario: { select: { nombre: true } },
        tecnico: { select: { nombre: true, comisionPct: true } },
        rubro: { select: { nombre: true, emoji: true } },
        pagos: true,
      },
    });

    res.json({ solicitudes });
  } catch (err) { next(err); }
};

exports.resolverDisputa = async (req, res, next) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(422).json({ errors: errors.array() });

    if (!req.user.esAdmin) {
      const solicitud = await prisma.solicitud.findUnique({ where: { id: req.params.id }, select: { disputaAsignadoAId: true } });
      if (!solicitud) throw new AppError('Solicitud no encontrada', 404);
      if (solicitud.disputaAsignadoAId !== req.user.id) throw new AppError('Este caso está asignado a otro agente', 403);
    }

    const resultado = await aplicarResolucionDisputa(
      req.io,
      req.params.id,
      req.body.resolucion,
      req.body.montoReembolso ? parseFloat(req.body.montoReembolso) : null,
      { id: req.user.id, nombre: req.user.nombre },
    );
    res.json(resultado);
  } catch (err) { next(err); }
};

// ─────────────────────────────────────────────
// Cancelaciones, con las señales de que cliente y técnico pudieron arreglarse por fuera
// ─────────────────────────────────────────────
exports.listarCancelaciones = async (req, res, next) => {
  try {
    const hace30Dias = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const [filas, recientes, sanciones, devoluciones] = await Promise.all([
      prisma.cancelacion.findMany({ orderBy: { createdAt: 'desc' }, take: 200 }),
      prisma.cancelacion.findMany({ where: { createdAt: { gte: hace30Dias }, tecnicoId: { not: null } } }),
      prisma.sancion.findMany({ orderBy: { createdAt: 'desc' }, take: 500 }),
      // Devoluciones que Flow no ha completado: la plata todavía no le llega al cliente
      prisma.pago.findMany({
        where: { reembolsoEstado: { in: ['created', 'accepted', 'rejected', 'canceled'] } },
        orderBy: { updatedAt: 'desc' },
        take: 100,
        select: {
          id: true, reembolsoEstado: true, reembolsoMonto: true, updatedAt: true,
          solicitud: { select: { id: true, codigo: true, trabajo: true, usuario: { select: { nombre: true, email: true } } } },
        },
      }),
    ]);
    const ids = (campo) => [...new Set([...filas, ...recientes].map(f => f[campo]).filter(Boolean))];
    const [solicitudes, tecnicos] = await Promise.all([
      prisma.solicitud.findMany({
        where: { id: { in: ids('solicitudId') } },
        select: { id: true, codigo: true, trabajo: true, usuario: { select: { nombre: true } } },
      }),
      prisma.tecnico.findMany({
        where: { id: { in: [...ids('tecnicoId'), ...sanciones.map(s => s.tecnicoId)] } },
        select: { id: true, nombre: true },
      }),
    ]);
    const solicitud = new Map(solicitudes.map(s => [s.id, s]));
    const nombre = new Map(tecnicos.map(t => [t.id, t.nombre]));

    // Por técnico: fallas en 30 días, suspensión vigente y revisión pendiente
    const ahora = new Date();
    const vigente = (s) => s.tipo === 'suspension' && !s.resueltaAt && s.hasta > ahora;
    const pendiente = (s) => s.tipo === 'revision' && !s.resueltaAt;
    const resumen = resumenPorTecnico(recientes);
    // Quien tiene algo abierto aparece aunque sus fallas ya sean antiguas
    for (const s of sanciones) {
      if ((vigente(s) || pendiente(s)) && !resumen.some(r => r.tecnicoId === s.tecnicoId)) {
        resumen.push({ tecnicoId: s.tecnicoId, noPudoIr: 0, noLlego: 0, enPuerta: 0, tardias: 0, seguido: false });
      }
    }
    const conSanciones = resumen.map(r => {
      const suyas = sanciones.filter(s => s.tecnicoId === r.tecnicoId);
      const hasta = suyas.filter(vigente).map(s => s.hasta).sort((a, b) => b - a)[0] || null;
      const revision = suyas.find(pendiente);
      return {
        ...r,
        nombre: nombre.get(r.tecnicoId),
        fallas: recientes.filter(c => c.tecnicoId === r.tecnicoId && c.createdAt >= VIGENTE_DESDE && esFalla(c)).length,
        suspendidoHasta: hasta,
        revision: revision ? { motivo: revision.motivo, createdAt: revision.createdAt } : null,
        historial: suyas.slice(0, 10),
      };
    });
    // Primero lo que espera una decisión
    conSanciones.sort((a, b) => !!b.revision - !!a.revision);

    res.json({
      cancelaciones: filas.map(f => ({
        ...f,
        tipo: tipoCancelacion(f),
        posibleArreglo: posibleArreglo(f),
        codigo: solicitud.get(f.solicitudId)?.codigo,
        trabajo: solicitud.get(f.solicitudId)?.trabajo,
        cliente: solicitud.get(f.solicitudId)?.usuario?.nombre,
        tecnico: nombre.get(f.tecnicoId),
      })),
      tecnicos: conSanciones,
      devoluciones: devoluciones.map(d => ({
        id: d.id,
        estado: d.reembolsoEstado,
        monto: d.reembolsoMonto,
        actualizada: d.updatedAt,
        solicitudId: d.solicitud?.id,
        codigo: d.solicitud?.codigo,
        trabajo: d.solicitud?.trabajo,
        cliente: d.solicitud?.usuario?.nombre,
        email: d.solicitud?.usuario?.email,
      })),
    });
  } catch (err) { next(err); }
};

// Lo que decide una persona sobre un técnico en revisión o suspendido
exports.decidirSancion = async (req, res, next) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(422).json({ errors: errors.array() });

    await decidirSancion(req.io, {
      tecnicoId: req.params.tecnicoId,
      accion: req.body.accion,
      dias: Number(req.body.dias),
      nota: req.body.nota,
      agente: req.user.nombre || 'Soporte FixYa',
    });
    res.json({ message: 'Decisión registrada' });
  } catch (err) { next(err); }
};

// ─────────────────────────────────────────────
// Vista general de solicitudes (lectura)
// ─────────────────────────────────────────────
exports.listarSolicitudes = async (req, res, next) => {
  try {
    const { estado, rubro, limit } = req.query;
    const where = {};
    if (estado) where.estado = estado;
    if (rubro) where.rubro = { nombre: rubro };

    const solicitudes = await prisma.solicitud.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: Math.min(parseInt(limit) || 50, 200),
      include: {
        usuario: { select: { nombre: true, telefono: true } },
        tecnico: { select: { nombre: true, telefono: true } },
        rubro: { select: { nombre: true, emoji: true } },
      },
    });
    res.json({ solicitudes });
  } catch (err) { next(err); }
};

exports.obtenerSolicitud = async (req, res, next) => {
  try {
    const solicitud = await prisma.solicitud.findUnique({
      where: { id: req.params.id },
      include: {
        usuario: { select: { nombre: true, email: true, telefono: true } },
        tecnico: { select: { nombre: true, email: true, telefono: true, comisionPct: true } },
        rubro: true,
        postulaciones: { include: { tecnico: { select: { nombre: true } } } },
        pagos: true,
        rating: true,
      },
    });
    if (!solicitud) throw new AppError('Solicitud no encontrada', 404);
    // Chat del trabajo: evidencia para resolver disputas
    const chat = await prisma.mensajeChat.findMany({
      where: { solicitudId: solicitud.id }, orderBy: { createdAt: 'asc' }, take: 300,
      select: { id: true, autorRol: true, texto: true, createdAt: true },
    });
    res.json({ solicitud, chat });
  } catch (err) { next(err); }
};

// ─────────────────────────────────────────────
// Vista general de técnicos y usuarios (lectura)
// ─────────────────────────────────────────────
exports.listarTecnicos = async (req, res, next) => {
  try {
    const tecnicos = await prisma.tecnico.findMany({
      where: { eliminadoAt: null }, // los eliminados ya no figuran
      orderBy: { createdAt: 'desc' },
      select: {
        id: true, nombre: true, email: true, telefono: true, rut: true,
        activo: true, inhabilitadoAt: true, inhabilitadoMotivo: true,
        pausadoAt: true, comisionPct: true, plan: true,
        ratingPromedio: true, totalRatings: true, trabajosCompletados: true,
        secCertificado: true, secVerificado: true, createdAt: true,
        banco: true, tipoCuenta: true, numeroCuenta: true, fechaNacimiento: true,
        rubros: { include: { rubro: { select: { nombre: true, emoji: true } } } },
      },
    });
    // Solo los identificadores: cada archivo se pide aparte al abrirlo
    const cedulas = await prisma.foto.findMany({
      where: { tipo: 'cedula', subidoPorId: { in: tecnicos.map(t => t.id) } },
      select: { id: true, subidoPorId: true },
    });
    // El número de cuenta nunca sale en la lista: solo si tiene cuenta registrada.
    // La fecha de nacimiento, como la cédula, solo a administradores.
    res.json({
      tecnicos: tecnicos.map(({ numeroCuenta, fechaNacimiento, pausadoAt, ...t }) => ({
        ...t, cuentaRegistrada: !!numeroCuenta,
        disponible: t.activo && !t.inhabilitadoAt && !pausadoAt,
        ...(req.user.esAdmin && { fechaNacimiento }),
        cedula: cedulas.filter(c => c.subidoPorId === t.id).map(c => c.id),
      })),
    });
  } catch (err) { next(err); }
};

// Cédula o certificado SEC subido en el registro (queda registro de quién lo abrió)
exports.verDocumento = async (req, res, next) => {
  try {
    const doc = /^[a-f0-9]{48}$/.test(req.params.id)
      ? await prisma.foto.findUnique({ where: { id: req.params.id } }) : null;
    if (!doc || !TIPOS_PRIVADOS.includes(doc.tipo)) throw new AppError('Documento no encontrado', 404);
    // La cédula solo la abre un administrador (quien aprueba el registro). El certificado SEC
    // lo revisa cualquier agente.
    if (doc.tipo === 'cedula' && !req.user.esAdmin) throw new AppError('Solo un administrador puede ver cédulas', 403);
    console.log(`[AUDIT] soporte ${req.user.id} abrió un documento (${doc.tipo}) del técnico ${doc.subidoPorId}`);
    res.set({
      'Content-Type': doc.mime,
      'Cache-Control': 'private, no-store',
      'Cross-Origin-Resource-Policy': 'cross-origin',
      'X-Content-Type-Options': 'nosniff',
      'Content-Disposition': 'inline',
    });
    res.send(Buffer.from(doc.datos));
  } catch (err) { next(err); }
};

// Aprobar el registro de un técnico nuevo. Un técnico se crea con activo:false y no
// puede ingresar ("pendiente de verificación") hasta que un administrador lo apruebe.
// Antes no existía ninguna forma de hacerlo desde la app: solo tocando la base de datos.
exports.aprobarTecnico = async (req, res, next) => {
  try {
    const t = await prisma.tecnico.findUnique({
      where: { id: req.params.id },
      select: { id: true, nombre: true, email: true, activo: true, inhabilitadoAt: true, eliminadoAt: true },
    });
    if (!t || t.eliminadoAt) throw new AppError('Técnico no encontrado', 404);
    if (t.activo) throw new AppError('Este técnico ya está aprobado', 409);
    if (t.inhabilitadoAt) throw new AppError('Este técnico está inhabilitado: usa «Habilitar»', 409);

    await prisma.tecnico.update({ where: { id: t.id }, data: { activo: true } });
    console.log(`[AUDIT] soporte ${req.user.id} aprobó el registro del técnico ${t.id}`);

    // Se le avisa por correo y queda en sus notificaciones. Si falla, igual queda aprobado
    notificarTecnico(req.io, t.id, {
      tipo: 'registro_aprobado',
      titulo: 'Registro aprobado ✅',
      cuerpo: 'Ya puedes ponerte disponible y recibir trabajos.',
    }).catch((e) => console.warn('No se pudo guardar el aviso de aprobación:', e.message));
    enviarEmailRegistroAprobado({ to: t.email, nombre: t.nombre })
      .catch((e) => console.warn('No se pudo enviar el correo de aprobación:', e.message));

    res.json({ message: 'Técnico aprobado: ya puede ingresar' });
  } catch (err) { next(err); }
};

// ─────────────────────────────────────────────
// Inhabilitar, habilitar y eliminar técnicos (solo administradores)
// ─────────────────────────────────────────────
const TRABAJOS_EN_CURSO = ['CONFIRMADO', 'EN_CAMINO', 'EN_TRABAJO'];
const TRABAJOS_SIN_RESOLVER = [...TRABAJOS_EN_CURSO, 'ESPERANDO_CONF', 'DISPUTADO'];
const NOMBRE_ELIMINADO = 'Técnico eliminado';

// Lo que cuelga de un técnico: se le muestra al administrador antes de actuar y frena los
// borrados que dejarían plata o trabajos sin resolver
async function impactoDe(tecnicoId) {
  const [enCurso, sinResolver, pagosPorResolver, trabajos, pagos, ratings, cancelaciones] = await Promise.all([
    prisma.solicitud.findMany({ where: { tecnicoId, estado: { in: TRABAJOS_EN_CURSO } }, select: { codigo: true } }),
    prisma.solicitud.findMany({ where: { tecnicoId, estado: { in: TRABAJOS_SIN_RESOLVER } }, select: { codigo: true } }),
    // Plata retenida, en disputa o ya liberada pero sin transferir al técnico
    prisma.pago.count({
      where: { tecnicoId, OR: [{ estado: { in: ['EN_ESCROW', 'DISPUTADO'] } }, { estado: 'LIBERADO', transferidoAt: null }] },
    }),
    prisma.solicitud.count({ where: { tecnicoId } }),
    prisma.pago.count({ where: { tecnicoId } }),
    prisma.rating.count({ where: { tecnicoId } }),
    prisma.cancelacion.count({ where: { tecnicoId } }),
  ]);
  return {
    enCurso: enCurso.map(s => s.codigo),
    sinResolver: sinResolver.map(s => s.codigo),
    pagosPorResolver,
    conHistorial: trabajos + pagos + ratings + cancelaciones > 0,
  };
}

// Cierra lo que el técnico tenga abierto: las sesiones (API, renovación y socket) dejan de valer
function cerrarAccesoTecnico(req, id) {
  olvidarSesion('tecnico', id);
  req.io?.in('tecnico:' + id).disconnectSockets(true);
}

exports.impactoTecnico = async (req, res, next) => {
  try {
    const t = await prisma.tecnico.findUnique({
      where: { id: req.params.id },
      select: { id: true, nombre: true, activo: true, inhabilitadoAt: true, eliminadoAt: true },
    });
    if (!t || t.eliminadoAt) throw new AppError('Técnico no encontrado', 404);
    res.json({ nombre: t.nombre, activo: t.activo, inhabilitado: !!t.inhabilitadoAt, ...(await impactoDe(t.id)) });
  } catch (err) { next(err); }
};

exports.inhabilitarTecnico = async (req, res, next) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(422).json({ error: errors.array()[0].msg, errors: errors.array() });

    const t = await prisma.tecnico.findUnique({
      where: { id: req.params.id },
      select: { id: true, activo: true, inhabilitadoAt: true, eliminadoAt: true },
    });
    if (!t || t.eliminadoAt) throw new AppError('Técnico no encontrado', 404);
    if (t.inhabilitadoAt) throw new AppError('Este técnico ya está inhabilitado', 409);
    if (!t.activo) throw new AppError('Este técnico espera la aprobación de su registro', 409);

    // Sigue pudiendo ingresar (ver sus pagos, corregir su cuenta, terminar lo asignado), pero
    // no ponerse disponible ni tomar trabajos nuevos
    await prisma.$transaction([
      prisma.tecnico.update({
        where: { id: t.id },
        data: { inhabilitadoAt: new Date(), inhabilitadoMotivo: req.body.motivo },
      }),
      // Sus ofertas abiertas dejan de mostrarse: el cliente ya no puede elegirlo
      prisma.postulacion.deleteMany({
        where: { tecnicoId: t.id, estado: 'pendiente', solicitud: { estado: { in: ['PENDIENTE', 'CON_POSTULANTES'] } } },
      }),
    ]);
    const { enCurso } = await impactoDe(t.id);
    req.io?.to('tecnico:' + t.id).emit('notif:cuenta_cambio', {}); // su app muestra el estado nuevo
    console.log(`[AUDIT] soporte ${req.user.id} inhabilitó al técnico ${t.id}${enCurso.length ? ` con ${enCurso.length} trabajo(s) en curso` : ''}: ${req.body.motivo}`);
    res.json({
      message: 'Técnico inhabilitado: puede ingresar, pero no ponerse disponible ni tomar trabajos nuevos.'
        + (enCurso.length ? ` Debe terminar sus trabajos en curso (${enCurso.join(', ')}).` : ''),
      enCurso,
    });
  } catch (err) { next(err); }
};

exports.habilitarTecnico = async (req, res, next) => {
  try {
    const t = await prisma.tecnico.findUnique({
      where: { id: req.params.id },
      select: { id: true, activo: true, inhabilitadoAt: true, pausadoAt: true, eliminadoAt: true },
    });
    if (!t || t.eliminadoAt) throw new AppError('Técnico no encontrado', 404);
    if (!t.inhabilitadoAt) {
      throw new AppError(t.activo ? 'Este técnico ya está activo' : 'Este técnico espera la aprobación de su registro: usa «Aprobar registro»', 409);
    }

    await prisma.tecnico.update({ where: { id: t.id }, data: { activo: true, inhabilitadoAt: null, inhabilitadoMotivo: null } });
    // Si tenía el interruptor encendido vuelve a estar disponible: los pedidos sin asignar
    // quedan en sus avisos. Si falla, igual queda habilitado
    if (!t.pausadoAt) await avisarTrabajosSinAsignar(t.id).catch(err => console.error('[Avisos]', err.message));
    req.io?.to('tecnico:' + t.id).emit('notif:cuenta_cambio', {});
    console.log(`[AUDIT] soporte ${req.user.id} habilitó al técnico ${t.id}`);
    res.json({ message: 'Técnico habilitado: ya puede tomar trabajos' });
  } catch (err) { next(err); }
};

// Eliminar un técnico (antes hay que inhabilitarlo, o ser un registro que no se aprobó).
// Sin historial de trabajos ni pagos se borra todo. Con historial no se puede borrar la fila
// sin dañar los pagos y calificaciones de otras personas: se borran sus datos personales y
// queda como «Técnico eliminado». Con trabajos sin resolver o plata por pagarle no se elimina.
exports.eliminarTecnico = async (req, res, next) => {
  try {
    const t = await prisma.tecnico.findUnique({
      where: { id: req.params.id },
      select: { id: true, activo: true, inhabilitadoAt: true, eliminadoAt: true },
    });
    if (!t || t.eliminadoAt) throw new AppError('Técnico no encontrado', 404);
    if (t.activo && !t.inhabilitadoAt) throw new AppError('Inhabilita al técnico antes de eliminarlo', 409);

    const imp = await impactoDe(t.id);
    if (imp.sinResolver.length) {
      throw new AppError(`Tiene trabajos sin resolver (${imp.sinResolver.join(', ')}). Resuélvelos antes de eliminarlo.`, 409);
    }
    if (imp.pagosPorResolver) {
      throw new AppError(`Tiene ${imp.pagosPorResolver} pago(s) retenido(s), en disputa o por transferir. Resuélvelos antes de eliminarlo.`, 409);
    }

    let modo;
    if (!imp.conHistorial) {
      modo = 'borrado';
      await prisma.$transaction([
        prisma.postulacion.deleteMany({ where: { tecnicoId: t.id } }),
        prisma.foto.deleteMany({ where: { subidoPorId: t.id, subidoPorRol: 'tecnico' } }),
        prisma.notificacion.deleteMany({ where: { destinoId: t.id, destinoTipo: 'tecnico' } }),
        prisma.ticketSoporte.deleteMany({ where: { autorId: t.id, autorRol: 'tecnico' } }),
        prisma.sancion.deleteMany({ where: { tecnicoId: t.id } }),
        prisma.tecnico.delete({ where: { id: t.id } }),
      ]);
    } else {
      modo = 'anonimizado';
      const ahora = new Date();
      const claveAlAzar = await bcrypt.hash(crypto.randomBytes(24).toString('hex'), 10);
      await prisma.$transaction([
        // Sus datos personales; las fotos de los trabajos se quedan (son evidencia de reclamos)
        prisma.foto.deleteMany({
          where: { subidoPorId: t.id, subidoPorRol: 'tecnico', tipo: { in: [...TIPOS_PRIVADOS, 'sec', 'avatar'] } },
        }),
        prisma.notificacion.deleteMany({ where: { destinoId: t.id, destinoTipo: 'tecnico' } }),
        prisma.tecnicoRubro.deleteMany({ where: { tecnicoId: t.id } }),
        prisma.ticketSoporte.updateMany({ where: { autorId: t.id, autorRol: 'tecnico' }, data: { autorNombre: NOMBRE_ELIMINADO } }),
        prisma.mensajeSoporte.updateMany({
          where: { autorTipo: 'tecnico', ticket: { autorId: t.id, autorRol: 'tecnico' } },
          data: { autorNombre: NOMBRE_ELIMINADO },
        }),
        prisma.tecnico.update({
          where: { id: t.id },
          data: {
            nombre: NOMBRE_ELIMINADO, email: `eliminado-${t.id}@fixya.invalid`, telefono: '', rut: `eliminado-${t.id}`,
            passwordHash: claveAlAzar, avatarUrl: null, fechaNacimiento: null, descripcion: null,
            banco: null, tipoCuenta: null, numeroCuenta: null, emailBanco: null,
            secCertificado: false, secDocUrl: null, secVencimiento: null, secVerificado: false,
            secEstado: null, secNumero: null, secMotivoRechazo: null,
            activo: false, disponible: false, latitud: null, longitud: null, ubicacionAt: null, fcmToken: null,
            resetTokenHash: null, resetTokenExp: null, sesionesDesde: ahora, eliminadoAt: ahora,
          },
        }),
      ]);
    }
    cerrarAccesoTecnico(req, t.id);
    console.log(`[AUDIT] soporte ${req.user.id} eliminó al técnico ${t.id} (${modo})`);
    res.json({ message: modo === 'borrado' ? 'Técnico eliminado' : 'Técnico eliminado: se conserva su historial sin datos personales', modo });
  } catch (err) { next(err); }
};

// ─────────────────────────────────────────────
// Certificaciones SEC: revisión manual del certificado que sube el técnico.
// Aprobar habilita los trabajos SEC hasta la fecha de vencimiento; rechazar
// exige un motivo que ve el técnico.
// ─────────────────────────────────────────────
exports.listarSec = async (req, res, next) => {
  try {
    const resueltas = req.query.estado === 'resueltas';
    const tecnicos = await prisma.tecnico.findMany({
      where: resueltas ? { secEstado: { in: ['aprobado', 'rechazado'] } } : { secEstado: 'pendiente' },
      orderBy: resueltas ? { secRevisadoAt: 'desc' } : { updatedAt: 'asc' },
      take: 100,
      select: {
        id: true, nombre: true, rut: true, email: true, secDocUrl: true, secVencimiento: true,
        secNumero: true, secEstado: true, secMotivoRechazo: true, secRevisadoPorNombre: true, secRevisadoAt: true,
        rubros: { include: { rubro: { select: { nombre: true, emoji: true } } } },
      },
    });
    res.json({ tecnicos });
  } catch (err) { next(err); }
};

exports.decidirSec = async (req, res, next) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(422).json({ error: errors.array()[0].msg, errors: errors.array() });
    const { decision } = req.body;
    const motivo = String(req.body.motivo || '').trim().slice(0, 300);

    const t = await prisma.tecnico.findUnique({ where: { id: req.params.id }, select: { id: true, secEstado: true } });
    if (!t) throw new AppError('Técnico no encontrado', 404);
    if (t.secEstado !== 'pendiente') throw new AppError('Esta certificación ya fue revisada', 409);
    const aprobar = decision === 'aprobar';
    if (!aprobar && !motivo) throw new AppError('Escribe el motivo del rechazo: lo verá el técnico', 422);

    await prisma.tecnico.update({
      where: { id: t.id },
      data: {
        secEstado: aprobar ? 'aprobado' : 'rechazado',
        secVerificado: aprobar,
        secMotivoRechazo: aprobar ? null : motivo,
        secRevisadoPorNombre: req.user.nombre || 'Soporte FixYa',
        secRevisadoAt: new Date(),
      },
    });

    await notificarTecnico(req.io, t.id, {
      tipo: 'sec_resultado',
      titulo: aprobar ? '🛡️ Certificación SEC aprobada' : 'Certificado SEC rechazado',
      cuerpo: aprobar ? 'Ya puedes tomar trabajos de electricidad.' : 'Motivo: ' + motivo,
    });
    res.json({ message: aprobar ? 'Certificación aprobada' : 'Certificación rechazada' });
  } catch (err) { next(err); }
};

// Solo administradores: datos completos de la cuenta bancaria de un técnico,
// necesarios para transferirle sus pagos mientras no haya pagos automáticos.
// Cada consulta queda en el log del servidor.
exports.verCuentaTecnico = async (req, res, next) => {
  try {
    const t = await prisma.tecnico.findUnique({
      where: { id: req.params.id },
      select: { id: true, nombre: true, rut: true, email: true, banco: true, tipoCuenta: true, numeroCuenta: true, emailBanco: true },
    });
    if (!t) throw new AppError('Técnico no encontrado', 404);
    if (!t.numeroCuenta) throw new AppError('Este técnico aún no registra cuenta bancaria', 404);

    let numeroCuenta;
    try { numeroCuenta = descifrar(t.numeroCuenta); }
    catch { throw new AppError('No se pudo descifrar la cuenta (revisa DATA_ENCRYPTION_KEY)', 500); }

    console.log(`[AUDIT] soporte ${req.user.id} consultó la cuenta bancaria del técnico ${t.id}`);
    res.json({
      titular: { nombre: t.nombre, rut: t.rut, email: t.email },
      cuenta: { banco: t.banco, tipoCuenta: t.tipoCuenta, numeroCuenta, emailBanco: t.emailBanco },
    });
  } catch (err) { next(err); }
};

// ─────────────────────────────────────────────
// Transferencias a técnicos. "LIBERADO" es solo un estado: la plata se transfiere
// a mano, y aquí queda registrado qué ya se transfirió (no mueve dinero).
// ─────────────────────────────────────────────
exports.listarTransferencias = async (req, res, next) => {
  try {
    const hechas = req.query.estado === 'hechas';
    const pagos = await prisma.pago.findMany({
      where: { estado: 'LIBERADO', transferidoAt: hechas ? { not: null } : null },
      orderBy: hechas ? { transferidoAt: 'desc' } : { liberadoAt: 'asc' },
      take: hechas ? 100 : 500,
      select: {
        id: true, tipo: true, montoTecnico: true, tecnicoId: true, liberadoAt: true,
        transferidoAt: true, transferidoPorNombre: true, transferenciaRef: true,
        tecnico: { select: { nombre: true, rut: true, banco: true, tipoCuenta: true, numeroCuenta: true } },
        solicitud: { select: { id: true, codigo: true, trabajo: true } },
      },
    });
    // El número de cuenta no sale en la lista: se ve con "Ver cuenta" (queda auditado)
    res.json({
      pagos: pagos.map(({ tecnico: { numeroCuenta, ...t }, ...p }) => ({ ...p, tecnico: { ...t, cuentaRegistrada: !!numeroCuenta } })),
    });
  } catch (err) { next(err); }
};

exports.marcarTransferidos = async (req, res, next) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(422).json({ errors: errors.array() });

    const ids = [...new Set(req.body.pagoIds)];
    const referencia = (req.body.referencia || '').trim() || null;
    const porMarcar = { id: { in: ids }, estado: 'LIBERADO', transferidoAt: null };

    const pagos = await prisma.pago.findMany({ where: porMarcar });
    // Todo o nada: si la lista cambió, el monto transferido podría no calzar
    if (pagos.length !== ids.length) throw new AppError('La lista cambió o ya estaba marcada. Recarga e inténtalo de nuevo.', 409);
    if (new Set(pagos.map(p => p.tecnicoId)).size > 1) throw new AppError('Marca un técnico a la vez', 422);

    const marcados = await prisma.pago.updateMany({
      where: porMarcar,
      data: { transferidoAt: new Date(), transferidoPorId: req.user.id, transferidoPorNombre: req.user.nombre || null, transferenciaRef: referencia },
    });

    const total = pagos.reduce((suma, p) => suma + p.montoTecnico, 0);
    console.log(`[AUDIT] soporte ${req.user.id} marcó como transferidos ${marcados.count} pago(s) del técnico ${pagos[0].tecnicoId}`);
    await notificarTecnico(req.io, pagos[0].tecnicoId, {
      tipo: 'pago_transferido',
      titulo: 'Transferencia enviada 💸',
      cuerpo: `Te transferimos $${Math.round(total).toLocaleString('es-CL')} a tu cuenta registrada.`,
      solicitudId: pagos[0].solicitudId,
    });

    res.json({ message: 'Transferencia registrada', cantidad: marcados.count, total });
  } catch (err) { next(err); }
};

exports.listarUsuarios = async (_req, res, next) => {
  try {
    const usuarios = await prisma.usuario.findMany({
      orderBy: { createdAt: 'desc' },
      select: {
        id: true, nombre: true, email: true, telefono: true,
        emailVerificado: true, telefonoVerif: true, createdAt: true,
        _count: { select: { solicitudes: true } },
      },
    });
    res.json({ usuarios });
  } catch (err) { next(err); }
};

// ─────────────────────────────────────────────
// Dashboard — números rápidos
// ─────────────────────────────────────────────
exports.dashboard = async (req, res, next) => {
  try {
    const [
      solicitudesActivas, tecnicosActivos, usuariosTotal,
      tarifasPendientes, disputasPendientes, pagosEnEscrow, mensajesPendientes, secPendientes,
      revisionesPendientes,
    ] = await Promise.all([
      prisma.solicitud.count({ where: { estado: { notIn: ['COMPLETADO', 'CANCELADO'] } } }),
      prisma.tecnico.count({ where: { activo: true, inhabilitadoAt: null } }),
      prisma.usuario.count(),
      prisma.solicitud.count({ where: { modTarifaEstado: 'pendiente_revision' } }),
      prisma.solicitud.count({ where: { disputaEstado: 'abierta' } }),
      prisma.pago.count({ where: { estado: 'EN_ESCROW' } }),
      // Consultas esperando respuesta (un agente solo cuenta las asignadas a él)
      prisma.ticketSoporte.count({ where: { estado: 'abierto', ...(req.user.esAdmin ? {} : { asignadoAId: req.user.id }) } }),
      prisma.tecnico.count({ where: { secEstado: 'pendiente' } }),
      prisma.sancion.count({ where: { tipo: 'revision', resueltaAt: null } }),
    ]);

    res.json({ solicitudesActivas, tecnicosActivos, usuariosTotal, tarifasPendientes, disputasPendientes, pagosEnEscrow, mensajesPendientes, secPendientes, revisionesPendientes });
  } catch (err) { next(err); }
};
