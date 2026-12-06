const crypto = require('crypto');
const prisma = require('../lib/prisma');
const { validationResult } = require('express-validator');
const { AppError } = require('../utils/AppError');
const { notificarUsuario, notificarTecnico } = require('../services/notificacionService');

// Consultas a soporte dentro de la app. Dos lados:
//  · cliente / técnico (rutas /api/soporte-tickets): crear, ver las suyas, escribir
//  · agentes de soporte (rutas /api/soporte/tickets): ver, responder, cerrar

const ASUNTOS = ['Problema con un trabajo', 'Pagos', 'Mi cuenta', 'Sugerencia', 'Otro'];
const MAX_ABIERTAS = 3;  // por persona, para evitar abuso
const MAX_TEXTO = 2000;

// "SP-A1B2C3": 6 hex aleatorios (el campo es único)
const codigoTicket = () => 'SP-' + crypto.randomBytes(3).toString('hex').toUpperCase();

function errorValidacion(req, res) {
  const errors = validationResult(req);
  if (errors.isEmpty()) return false;
  res.status(422).json({ error: errors.array()[0].msg, errors: errors.array() });
  return true;
}

// Mismo criterio que los casos de tarifa y disputas: el agente con menos
// consultas sin cerrar; empate → la cuenta más antigua.
async function asignarAgente() {
  const cuentas = await prisma.soporte.findMany({ where: { activo: true }, orderBy: { createdAt: 'asc' } });
  if (!cuentas.length) return null;
  const conteos = await Promise.all(cuentas.map(c =>
    prisma.ticketSoporte.count({ where: { asignadoAId: c.id, estado: { not: 'cerrado' } } })
  ));
  let i = 0;
  conteos.forEach((n, k) => { if (n < conteos[i]) i = k; });
  return cuentas[i];
}

const resumen = (t) => ({
  id: t.id, codigo: t.codigo, asunto: t.asunto, estado: t.estado,
  noLeidoAutor: t.noLeidoAutor, createdAt: t.createdAt, updatedAt: t.updatedAt,
  ultimoMensaje: t.mensajes && t.mensajes[0] ? { autorTipo: t.mensajes[0].autorTipo, texto: t.mensajes[0].texto.slice(0, 120) } : null,
});

// ───────────── Cliente / técnico ─────────────

async function nombreDelAutor(user) {
  const modelo = user.rol === 'usuario' ? prisma.usuario : prisma.tecnico;
  const p = await modelo.findUnique({ where: { id: user.id }, select: { nombre: true } });
  return p ? p.nombre : 'Usuario';
}

exports.crear = async (req, res, next) => {
  try {
    if (errorValidacion(req, res)) return;
    const { asunto, mensaje, solicitudId } = req.body;

    const abiertas = await prisma.ticketSoporte.count({ where: { autorId: req.user.id, estado: { not: 'cerrado' } } });
    if (abiertas >= MAX_ABIERTAS) throw new AppError(`Ya tienes ${MAX_ABIERTAS} consultas abiertas. Espera la respuesta de soporte o ciérralas.`, 409);

    // Si la consulta es por un trabajo, tiene que ser uno en el que participa
    if (solicitudId) {
      const s = await prisma.solicitud.findUnique({ where: { id: solicitudId }, select: { usuarioId: true, tecnicoId: true } });
      const participa = s && (req.user.rol === 'usuario' ? s.usuarioId === req.user.id : s.tecnicoId === req.user.id);
      if (!participa) throw new AppError('Ese trabajo no es tuyo', 403);
    }

    const nombre = await nombreDelAutor(req.user);
    const agente = await asignarAgente();
    const ticket = await prisma.ticketSoporte.create({
      data: {
        codigo: codigoTicket(),
        autorId: req.user.id, autorRol: req.user.rol, autorNombre: nombre,
        solicitudId: solicitudId || null,
        asunto,
        asignadoAId: agente ? agente.id : null,
        asignadoANombre: agente ? agente.nombre : null,
        mensajes: { create: { autorTipo: req.user.rol, autorNombre: nombre, texto: mensaje } },
      },
      include: { mensajes: true },
    });
    res.status(201).json({ message: 'Consulta enviada. Soporte te responderá por aquí.', ticket: resumen({ ...ticket, mensajes: [] }) });
  } catch (err) { next(err); }
};

exports.misTickets = async (req, res, next) => {
  try {
    const tickets = await prisma.ticketSoporte.findMany({
      where: { autorId: req.user.id },
      orderBy: { updatedAt: 'desc' },
      take: 30,
      include: { mensajes: { orderBy: { createdAt: 'desc' }, take: 1 } },
    });
    res.json({ tickets: tickets.map(resumen), sinLeer: tickets.filter(t => t.noLeidoAutor).length });
  } catch (err) { next(err); }
};

async function ticketPropio(id, userId) {
  const t = await prisma.ticketSoporte.findUnique({ where: { id }, include: { mensajes: { orderBy: { createdAt: 'asc' } } } });
  if (!t) throw new AppError('Consulta no encontrada', 404);
  if (t.autorId !== userId) throw new AppError('Sin acceso', 403);
  return t;
}

exports.obtener = async (req, res, next) => {
  try {
    const t = await ticketPropio(req.params.id, req.user.id);
    if (t.noLeidoAutor) await prisma.ticketSoporte.update({ where: { id: t.id }, data: { noLeidoAutor: false } });
    res.json({ ticket: { ...resumen({ ...t, mensajes: [] }), noLeidoAutor: false, mensajes: t.mensajes } });
  } catch (err) { next(err); }
};

exports.escribir = async (req, res, next) => {
  try {
    if (errorValidacion(req, res)) return;
    const t = await ticketPropio(req.params.id, req.user.id);
    if (t.estado === 'cerrado') throw new AppError('Esta consulta está cerrada. Abre una nueva si necesitas más ayuda.', 409);
    const nombre = await nombreDelAutor(req.user);
    await prisma.mensajeSoporte.create({ data: { ticketId: t.id, autorTipo: req.user.rol, autorNombre: nombre, texto: req.body.mensaje } });
    await prisma.ticketSoporte.update({ where: { id: t.id }, data: { estado: 'abierto' } });
    res.status(201).json({ message: 'Mensaje enviado' });
  } catch (err) { next(err); }
};

exports.cerrarPropio = async (req, res, next) => {
  try {
    const t = await ticketPropio(req.params.id, req.user.id);
    await prisma.ticketSoporte.update({ where: { id: t.id }, data: { estado: 'cerrado' } });
    res.json({ message: 'Consulta cerrada' });
  } catch (err) { next(err); }
};

// ───────────── Agentes de soporte ─────────────

// Un agente (no admin) solo ve las consultas asignadas a él; el admin ve todas.
const visibles = (req) => (req.user.esAdmin ? {} : { asignadoAId: req.user.id });

exports.soporteListar = async (req, res, next) => {
  try {
    const { estado } = req.query; // 'pendientes' (abierto) | 'respondidos' | 'cerrados' | undefined = sin cerrar
    const where = { ...visibles(req) };
    if (estado === 'pendientes') where.estado = 'abierto';
    else if (estado === 'respondidos') where.estado = 'respondido';
    else if (estado === 'cerrados') where.estado = 'cerrado';
    else where.estado = { not: 'cerrado' };

    const tickets = await prisma.ticketSoporte.findMany({
      where, orderBy: { updatedAt: 'desc' }, take: 100,
      include: { mensajes: { orderBy: { createdAt: 'desc' }, take: 1 } },
    });
    res.json({ tickets: tickets.map(t => ({ ...resumen(t), autorNombre: t.autorNombre, autorRol: t.autorRol, asignadoANombre: t.asignadoANombre })) });
  } catch (err) { next(err); }
};

async function ticketVisible(req) {
  const t = await prisma.ticketSoporte.findFirst({
    where: { id: req.params.id, ...visibles(req) },
    include: { mensajes: { orderBy: { createdAt: 'asc' } } },
  });
  if (!t) throw new AppError('Consulta no encontrada', 404);
  return t;
}

exports.soporteObtener = async (req, res, next) => {
  try { res.json({ ticket: await ticketVisible(req) }); } catch (err) { next(err); }
};

exports.soporteResponder = async (req, res, next) => {
  try {
    if (errorValidacion(req, res)) return;
    const t = await ticketVisible(req);
    if (t.estado === 'cerrado') throw new AppError('La consulta está cerrada', 409);
    await prisma.mensajeSoporte.create({ data: { ticketId: t.id, autorTipo: 'soporte', autorNombre: req.user.nombre || 'Soporte FixYa', texto: req.body.mensaje } });
    await prisma.ticketSoporte.update({ where: { id: t.id }, data: { estado: 'respondido', noLeidoAutor: true } });

    // Aviso en vivo + push al cliente o técnico
    const aviso = { tipo: 'soporte_respuesta', titulo: 'Soporte te respondió', cuerpo: req.body.mensaje.slice(0, 120), ticketId: t.id };
    if (t.autorRol === 'usuario') await notificarUsuario(req.io, t.autorId, aviso);
    else await notificarTecnico(req.io, t.autorId, aviso);

    res.status(201).json({ message: 'Respuesta enviada' });
  } catch (err) { next(err); }
};

exports.soporteCerrar = async (req, res, next) => {
  try {
    const t = await ticketVisible(req);
    await prisma.ticketSoporte.update({ where: { id: t.id }, data: { estado: 'cerrado' } });
    res.json({ message: 'Consulta cerrada' });
  } catch (err) { next(err); }
};

exports.ASUNTOS = ASUNTOS;
exports.MAX_TEXTO = MAX_TEXTO;
