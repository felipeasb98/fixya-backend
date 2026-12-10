const express = require('express');
const router  = express.Router();
const { body } = require('express-validator');
const { validationResult } = require('express-validator');
const prisma = require('../lib/prisma');
const { authenticate } = require('../middlewares/authenticate');
const { soloRol } = require('../middlewares/soloRol');
const { AppError } = require('../utils/AppError');
const { desglosarPagoCliente } = require('../utils/helpers');
const { notificarTecnico, notificarUsuario } = require('../services/notificacionService');
const {
  crearPago, confirmarPago, reembolsar,
  crearClienteFlow, registrarTarjeta, estadoRegistroTarjeta, eliminarTarjeta,
} = require('../services/flowService');
const { datosReembolso, revisarReembolso } = require('../services/reembolsosService');
const { AVISO_ACEPTAR_REEMBOLSO } = require('../utils/cancelacion');

// ─────────────────────────────────────────────────────────────
// POST /api/pagos/iniciar
// Cliente inicia el pago vía Flow
// ─────────────────────────────────────────────────────────────
router.post('/iniciar', authenticate, soloRol('usuario'), [
  body('solicitudId').notEmpty(),
], async (req, res, next) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(422).json({ errors: errors.array() });

    const { solicitudId } = req.body;

    const solicitud = await prisma.solicitud.findUnique({
      where: { id: solicitudId },
      include: { tecnico: true, usuario: true },
    });
    if (!solicitud) throw new AppError('Solicitud no encontrada', 404);
    if (solicitud.usuarioId !== req.user.id) throw new AppError('Sin acceso', 403);
    if (!['ACEPTADA', 'CONFIRMADO', 'EN_CAMINO', 'EN_TRABAJO'].includes(solicitud.estado)) {
      throw new AppError('La solicitud no está lista para pagar', 409);
    }

    // Verificar si ya hay un pago inicial iniciado
    const pagoExistente = await prisma.pago.findFirst({ where: { solicitudId, tipo: 'inicial' } });
    if (pagoExistente && pagoExistente.estado !== 'PENDIENTE') {
      throw new AppError('Esta solicitud ya fue pagada', 409);
    }

    // Reintento: antes de crear otra orden, preguntar a Flow por la anterior.
    // Puede estar pagada y que su aviso todavía no haya llegado.
    if (pagoExistente?.proveedorId) {
      const anterior = await confirmarPago(pagoExistente.proveedorId);
      if (anterior.ok) {
        await registrarPagoConfirmado(req.io, { ...pagoExistente, solicitud }, anterior, pagoExistente.proveedorId);
        throw new AppError('Tu pago anterior ya quedó aprobado. No tienes que pagar de nuevo.', 409);
      }
    }

    const monto       = solicitud.totalFinal || solicitud.totalEstimado;
    // El cliente paga valor × 1.10: el técnico recibe el valor, FixYa el 10%
    const comisionPct = solicitud.tecnico?.comisionPct || 10;
    const { alTecnico: montoTecnico, comision: comisionMonto } = desglosarPagoCliente(monto, comisionPct);

    // Crear o actualizar registro de pago (sin tocar el estado: si el aviso de Flow
    // llega justo ahora, no debe volver a PENDIENTE)
    const pago = pagoExistente
      ? await prisma.pago.update({
          where: { id: pagoExistente.id },
          data: { monto, comisionPct, comisionMonto, montoTecnico, metodo: 'flow' },
        })
      : await prisma.pago.create({
          data: {
            solicitudId,
            tecnicoId:    solicitud.tecnicoId,
            monto,
            comisionPct,
            comisionMonto,
            montoTecnico,
            metodo: 'flow',
            tipo: 'inicial',
            estado: 'PENDIENTE',
          },
        });

    // Crear pago en Flow
    const baseUrl = process.env.BACKEND_URL || 'https://fixya-backend-production.up.railway.app';
    const { token, urlPago } = await crearPago({
      commerceOrder:   pago.id,
      amount:          monto,
      subject:         `FixYa · ${solicitud.trabajo} · ${solicitud.codigo}`,
      email:           solicitud.usuario.email,
      urlConfirmacion: `${baseUrl}/api/pagos/webhook/flow`,
      urlRetorno:      `${baseUrl}/api/pagos/retorno`,
    });

    // Guardar token de Flow
    await prisma.pago.update({
      where: { id: pago.id },
      data:  { proveedorId: token },
    });

    res.json({
      message: 'Pago iniciado',
      pagoId: pago.id,
      urlPago,
      monto,
      desglose: {
        manoDeObra:  solicitud.moBase,
        materiales:  solicitud.matEstimado || 0,
        comision:    comisionMonto,
        total:       monto,
        alTecnico:   montoTecnico,
      },
    });
  } catch (err) { next(err); }
});

// ─────────────────────────────────────────────────────────────
// POST /api/pagos/adicional/iniciar
// Cliente paga el adicional que ya aceptó (modTarifaEstado === 'aceptada')
// ─────────────────────────────────────────────────────────────
router.post('/adicional/iniciar', authenticate, soloRol('usuario'), [
  body('solicitudId').notEmpty(),
], async (req, res, next) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(422).json({ errors: errors.array() });

    const { solicitudId } = req.body;

    const solicitud = await prisma.solicitud.findUnique({
      where: { id: solicitudId },
      include: { tecnico: true, usuario: true },
    });
    if (!solicitud) throw new AppError('Solicitud no encontrada', 404);
    if (solicitud.usuarioId !== req.user.id) throw new AppError('Sin acceso', 403);
    if (solicitud.modTarifaEstado !== 'aceptada') {
      throw new AppError('No hay un adicional aceptado pendiente de pago', 409);
    }

    const pagoInicial = await prisma.pago.findFirst({ where: { solicitudId, tipo: 'inicial' } });
    if (!pagoInicial) throw new AppError('No existe el pago inicial de esta solicitud', 409);

    const pagoAdicionalExistente = await prisma.pago.findFirst({ where: { solicitudId, tipo: 'adicional' } });
    // Tampoco si ya se liberó o devolvió: reabrirlo borraría ese registro
    if (pagoAdicionalExistente && pagoAdicionalExistente.estado !== 'PENDIENTE') {
      throw new AppError('El adicional ya fue pagado', 409);
    }

    const montoAdicional = Math.round((solicitud.totalFinal || 0) - pagoInicial.monto);
    if (montoAdicional <= 0) {
      throw new AppError('No hay monto adicional pendiente de cobrar', 409);
    }

    const comisionPct   = solicitud.tecnico?.comisionPct || 10;
    const { alTecnico: montoTecnico, comision: comisionMonto } = desglosarPagoCliente(montoAdicional, comisionPct);

    const pago = pagoAdicionalExistente
      ? await prisma.pago.update({
          where: { id: pagoAdicionalExistente.id },
          data: { monto: montoAdicional, comisionPct, comisionMonto, montoTecnico, metodo: 'flow', estado: 'PENDIENTE' },
        })
      : await prisma.pago.create({
          data: {
            solicitudId,
            tecnicoId:    solicitud.tecnicoId,
            monto:        montoAdicional,
            comisionPct,
            comisionMonto,
            montoTecnico,
            metodo: 'flow',
            tipo: 'adicional',
            estado: 'PENDIENTE',
          },
        });

    const baseUrl = process.env.BACKEND_URL || 'https://fixya-backend-production.up.railway.app';
    const { token, urlPago } = await crearPago({
      commerceOrder:   pago.id,
      amount:          montoAdicional,
      subject:         `FixYa · Adicional · ${solicitud.trabajo} · ${solicitud.codigo}`,
      email:           solicitud.usuario.email,
      urlConfirmacion: `${baseUrl}/api/pagos/webhook/flow`,
      urlRetorno:      `${baseUrl}/api/pagos/retorno`,
    });

    await prisma.pago.update({
      where: { id: pago.id },
      data:  { proveedorId: token },
    });

    res.json({
      message: 'Pago de adicional iniciado',
      pagoId: pago.id,
      urlPago,
      monto: montoAdicional,
      desglose: {
        // M.O. = lo que recibe el técnico; la diferencia hasta el total es la
        // comisión (la app la muestra como "Gastos operativos"). Antes se
        // mostraba el total completo como M.O. y $0 de gastos.
        manoDeObra: montoTecnico,
        materiales: 0,
        comision:   comisionMonto,
        total:      montoAdicional,
        alTecnico:  montoTecnico,
        mo:         montoTecnico,
      },
    });
  } catch (err) { next(err); }
});

// ─────────────────────────────────────────────────────────────
// POST /api/pagos/webhook/flow
// Flow llama aquí cuando el pago se confirma
// ─────────────────────────────────────────────────────────────
router.post('/webhook/flow', async (req, res, next) => {
  try {
    const { token } = req.body;
    if (!token) return res.status(400).json({ error: 'Token requerido' });

    // Consultar estado real del pago en Flow
    const resultado = await confirmarPago(token);

    let pago = await prisma.pago.findFirst({
      where: { proveedorId: token },
      include: { solicitud: true },
    });
    // Si se reintentó el pago, la orden anterior trae un token que ya no está
    // guardado: se reconoce por el número de orden, que es el id del pago
    if (!pago && resultado.commerceOrder) {
      pago = await prisma.pago.findUnique({
        where: { id: String(resultado.commerceOrder) },
        include: { solicitud: true },
      });
    }

    if (!pago) return res.status(404).json({ error: 'Pago no encontrado' });

    if (resultado.ok) await registrarPagoConfirmado(req.io, pago, resultado, token);

    res.json({ ok: true });
  } catch (err) { next(err); }
});

// Deja retenido un pago que Flow da por aprobado
async function registrarPagoConfirmado(io, pago, resultado, token) {
  // Flow puede repetir el aviso: un pago ya retenido, liberado o devuelto no
  // retrocede. El "where" por estado impide registrarlo dos veces a la vez.
  const tomado = await prisma.pago.updateMany({
    where: { id: pago.id, estado: 'PENDIENTE' },
    data: { estado: 'EN_ESCROW', escrowAt: new Date(), proveedorData: resultado, proveedorId: token },
  });
  if (tomado.count === 0) {
    // Otra orden del mismo pago también se aprobó: el cliente pagó dos veces
    const actual = await prisma.pago.findUnique({ where: { id: pago.id }, select: { proveedorId: true } });
    if (actual?.proveedorId && actual.proveedorId !== token) {
      console.error(`[PAGO DUPLICADO] pago ${pago.id} · $${pago.monto} · segunda orden aprobada: devolver`);
    }
    return;
  }

  // Terminó de pagar una solicitud que ya se había cancelado: se devuelve completo
  if (pago.solicitud.estado === 'CANCELADO') {
    const usuario = await prisma.usuario.findUnique({ where: { id: pago.solicitud.usuarioId }, select: { email: true } });
    const baseUrl = process.env.BACKEND_URL || 'https://fixya-backend-production.up.railway.app';
    const devuelto = await reembolsar({
      commerceTrxId: pago.id,
      tokenPago:     token,
      amount:        pago.monto,
      receiverEmail: usuario.email,
      urlCallBack:   `${baseUrl}/api/pagos/webhook/flow-refund`,
    }).catch(() => ({ ok: false }));
    if (devuelto.ok) {
      await prisma.pago.update({ where: { id: pago.id }, data: { estado: 'REEMBOLSADO', ...datosReembolso(devuelto.data, pago.monto) } });
      await notificarUsuario(io, pago.solicitud.usuarioId, {
        tipo:        'pago_devuelto',
        titulo:      'Devolución en proceso',
        cuerpo:      `La solicitud estaba cancelada: te devolvemos $${Math.round(pago.monto).toLocaleString('es-CL')}. ${AVISO_ACEPTAR_REEMBOLSO}`,
        solicitudId: pago.solicitudId,
      });
    } else {
      console.error(`[REEMBOLSO PENDIENTE] pago ${pago.id} · $${pago.monto} · pagado tras cancelar`);
    }
    return;
  }

  // Notificar al técnico que el pago fue recibido (con lo que él recibe, nunca
  // lo que pagó el cliente)
  if (pago.solicitud.tecnicoId) {
    const esAdicional = pago.tipo === 'adicional';
    await notificarTecnico(io, pago.solicitud.tecnicoId, {
      tipo:        esAdicional ? 'pago_adicional_recibido' : 'pago_recibido',
      titulo:      esAdicional ? '💰 Pago del adicional recibido' : '💰 Pago recibido',
      cuerpo:      `El cliente pagó${esAdicional ? ' el adicional' : ''}. Tú recibes $${Math.round(pago.montoTecnico).toLocaleString('es-CL')}, que se liberarán 48 horas después de que termines el trabajo.`,
      solicitudId: pago.solicitudId,
    });
  }
}

// ─────────────────────────────────────────────────────────────
// POST /api/pagos/webhook/flow-refund
// Flow llama aquí cuando el cliente acepta o rechaza una devolución.
// Solo llega el token: el estado se le pregunta a Flow, así un aviso
// falso no cambia nada.
// ─────────────────────────────────────────────────────────────
router.post('/webhook/flow-refund', async (req, res, next) => {
  try {
    const { token } = req.body;
    if (typeof token !== 'string' || !token) return res.status(400).json({ error: 'Token requerido' });

    const pago = await prisma.pago.findFirst({ where: { reembolsoToken: token } });
    if (pago) await revisarReembolso(req.io, pago);
    else console.log('[webhook/flow-refund] token sin pago asociado');

    res.json({ ok: true });
  } catch (err) { next(err); }
});

// ─────────────────────────────────────────────────────────────
// GET /api/pagos/retorno
// URL de retorno después del pago (Flow redirige aquí)
// ─────────────────────────────────────────────────────────────
router.get('/retorno', async (req, res) => {
  const { token } = req.query;
  const frontendUrl = process.env.FRONTEND_APP_URL || 'https://felipeasb98.github.io/fixya-app';

  if (!token) return res.redirect(`${frontendUrl}/app.html?pago=error`);

  try {
    const resultado = await confirmarPago(token);
    if (resultado.ok) {
      res.redirect(`${frontendUrl}/app.html?pago=ok`);
    } else {
      res.redirect(`${frontendUrl}/app.html?pago=fallido`);
    }
  } catch {
    res.redirect(`${frontendUrl}/app.html?pago=error`);
  }
});

// ─────────────────────────────────────────────────────────────
// POST /api/pagos/retorno
// Flow a veces redirige con POST — recibimos y hacemos GET redirect
// ─────────────────────────────────────────────────────────────
router.post('/retorno', async (req, res) => {
  const token = req.body?.token || req.query?.token;
  const frontendUrl = process.env.FRONTEND_APP_URL || 'https://felipeasb98.github.io/fixya-app';

  if (!token) return res.redirect(`${frontendUrl}/app.html?pago=error`);

  try {
    const resultado = await confirmarPago(token);
    if (resultado.ok) {
      res.redirect(`${frontendUrl}/app.html?pago=ok`);
    } else {
      res.redirect(`${frontendUrl}/app.html?pago=fallido`);
    }
  } catch {
    res.redirect(`${frontendUrl}/app.html?pago=error`);
  }
});

// ─────────────────────────────────────────────────────────────
// GET /api/pagos/historial
// ─────────────────────────────────────────────────────────────
router.get('/historial', authenticate, async (req, res, next) => {
  try {
    const { rol, id } = req.user;
    const where = rol === 'usuario'
      ? { solicitud: { usuarioId: id } }
      // PENDIENTE es un intento que el cliente no completó en Flow: no es plata del técnico
      : { tecnicoId: id, estado: { not: 'PENDIENTE' } };

    const pagos = await prisma.pago.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: 50,
      include: {
        solicitud: { select: { id: true, codigo: true, trabajo: true, comuna: true, createdAt: true, clienteConfirmoAt: true, confirmacionAutomaticaAt: true, disputaEstado: true } },
      },
    });

    // El técnico solo debe ver su monto neto (montoTecnico), nunca lo que
    // se le cobró al cliente (monto) — mismo criterio que en el frontend.
    const montoDe = (p) => (rol === 'tecnico' ? p.montoTecnico : p.monto);

    const ahora = new Date();
    const inicioHoy = new Date(ahora.getFullYear(), ahora.getMonth(), ahora.getDate());
    const diaSemana = inicioHoy.getDay(); // 0 = domingo
    const inicioSemana = new Date(inicioHoy);
    inicioSemana.setDate(inicioHoy.getDate() - (diaSemana === 0 ? 6 : diaSemana - 1));

    // Lo reembolsado no cuenta como trabajo cobrado
    // Cuenta igual lo que confirmó el cliente y lo que se confirmó solo por plazo
    const confirmadoDesde = (fecha) => pagos.filter(p => {
      const confirmadoAt = p.solicitud?.clienteConfirmoAt || p.solicitud?.confirmacionAutomaticaAt;
      return p.estado !== 'REEMBOLSADO' && p.estado !== 'PENDIENTE' &&
        confirmadoAt && new Date(confirmadoAt) >= fecha;
    });
    const confirmadosHoy = confirmadoDesde(inicioHoy);
    const confirmadosSemana = confirmadoDesde(inicioSemana);
    const pendientes = pagos.filter(p => p.estado === 'EN_ESCROW');
    const liberados = pagos.filter(p => p.estado === 'LIBERADO');

    const resumen = {
      totalGanado:    liberados.reduce((s, p) => s + montoDe(p), 0),
      hoy:            { count: confirmadosHoy.length, monto: confirmadosHoy.reduce((s, p) => s + montoDe(p), 0) },
      semana:         { monto: confirmadosSemana.reduce((s, p) => s + montoDe(p), 0) },
      pendientes:     { count: pendientes.length, monto: pendientes.reduce((s, p) => s + montoDe(p), 0) },
      totalPendiente: pendientes.reduce((s, p) => s + montoDe(p), 0),
    };

    // Referencias del procesador de pago: el técnico no las usa (confirmarPago ya
    // filtra la respuesta de Flow y no guarda datos de quien pagó). El token de la
    // devolución no sale a ninguna app.
    // Quién registró la transferencia y su referencia tampoco salen a las apps
    const publicos = pagos.map(({ reembolsoToken, transferidoPorId, transferidoPorNombre, transferenciaRef, ...p }) => p);
    const visibles = rol === 'tecnico'
      ? publicos.map(({ proveedorData, proveedorId, reembolsoEstado, reembolsoMonto, ...p }) => p)
      : publicos;
    res.json({ pagos: visibles, resumen });
  } catch (err) { next(err); }
});

// ─────────────────────────────────────────────────────────────
// Tarjeta guardada del cliente (Cargo Automático de Flow). La tarjeta se
// escribe en la página de Flow; aquí solo quedan marca y últimos 4 dígitos.
// ─────────────────────────────────────────────────────────────
const tarjetaDe = (u) => (u?.tarjetaUltimos4 ? { marca: u.tarjetaMarca, ultimos4: u.tarjetaUltimos4 } : null);

// En pruebas se muestra lo que respondió Flow, para saber qué falta activar
function errorFlow(mensaje, data) {
  console.error('[tarjeta]', mensaje, JSON.stringify(data));
  const detalle = process.env.FLOW_ENV !== 'production' && data?.message ? ` (Flow: ${data.message})` : '';
  return new AppError(mensaje + detalle, 502);
}

router.get('/tarjeta', authenticate, soloRol('usuario'), async (req, res, next) => {
  try {
    const usuario = await prisma.usuario.findUnique({ where: { id: req.user.id } });
    res.json({ tarjeta: tarjetaDe(usuario) });
  } catch (err) { next(err); }
});

router.post('/tarjeta/registrar', authenticate, soloRol('usuario'), async (req, res, next) => {
  try {
    const usuario = await prisma.usuario.findUnique({ where: { id: req.user.id } });
    if (!usuario) throw new AppError('Usuario no encontrado', 404);

    let customerId = usuario.flowCustomerId;
    if (!customerId) {
      const creado = await crearClienteFlow({ nombre: usuario.nombre, email: usuario.email, externalId: usuario.id });
      if (!creado.ok || !creado.data.customerId) throw errorFlow('No se pudo preparar el registro de la tarjeta.', creado.data);
      customerId = creado.data.customerId;
      await prisma.usuario.update({ where: { id: usuario.id }, data: { flowCustomerId: customerId } });
    }

    const baseUrl = process.env.BACKEND_URL || 'https://fixya-backend-production.up.railway.app';
    const registro = await registrarTarjeta({ customerId, urlRetorno: `${baseUrl}/api/pagos/tarjeta/retorno` });
    if (!registro.ok || !registro.data.token) throw errorFlow('No se pudo abrir el registro de la tarjeta.', registro.data);

    res.json({ url: `${registro.data.url}?token=${registro.data.token}` });
  } catch (err) { next(err); }
});

// Flow devuelve aquí al cliente con un token: el resultado se le pregunta a
// Flow, así una llamada falsa no cambia nada.
async function retornoTarjeta(req, res) {
  const token = req.body?.token || req.query?.token;
  const frontendUrl = process.env.FRONTEND_APP_URL || 'https://felipeasb98.github.io/fixya-app';
  const volver = (resultado) => res.redirect(`${frontendUrl}/app.html?tarjeta=${resultado}`);

  if (typeof token !== 'string' || !token) return volver('error');
  try {
    const estado = await estadoRegistroTarjeta(token);
    const d = estado.data;
    if (!estado.ok || String(d.status) !== '1' || !d.customerId || !d.last4CardDigits) {
      console.error('[tarjeta] registro no completado', JSON.stringify({ status: d.status, message: d.message }));
      return volver('fallido');
    }
    await prisma.usuario.updateMany({
      where: { flowCustomerId: d.customerId },
      data: {
        tarjetaMarca:        d.creditCardType || 'Tarjeta',
        tarjetaUltimos4:     String(d.last4CardDigits),
        tarjetaRegistradaAt: new Date(),
      },
    });
    volver('ok');
  } catch (err) {
    console.error('[tarjeta] error al revisar el registro', err.message);
    volver('error');
  }
}
router.get('/tarjeta/retorno', retornoTarjeta);
router.post('/tarjeta/retorno', retornoTarjeta);

router.delete('/tarjeta', authenticate, soloRol('usuario'), async (req, res, next) => {
  try {
    const usuario = await prisma.usuario.findUnique({ where: { id: req.user.id } });
    if (usuario?.flowCustomerId && usuario.tarjetaUltimos4) {
      const quitada = await eliminarTarjeta(usuario.flowCustomerId);
      if (!quitada.ok) throw errorFlow('No se pudo quitar la tarjeta.', quitada.data);
    }
    await prisma.usuario.update({
      where: { id: req.user.id },
      data: { tarjetaMarca: null, tarjetaUltimos4: null, tarjetaRegistradaAt: null },
    });
    res.json({ message: 'Tarjeta quitada', tarjeta: null });
  } catch (err) { next(err); }
});

// TEMPORAL - diagnóstico Flow
router.get('/_debug_flow', (req, res) => {
  const key = process.env.FLOW_API_KEY || '';
  const secret = process.env.FLOW_SECRET_KEY || '';
  res.json({
    apiKey: {
      existe: !!key,
      largo: key.length,
      primeros6: key.substring(0, 6),
      ultimos4: key.substring(key.length - 4),
      tieneEspacios: key !== key.trim(),
    },
    secret: {
      existe: !!secret,
      largo: secret.length,
      tieneEspacios: secret !== secret.trim(),
    },
    env: process.env.FLOW_ENV,
  });
});

// Debug — llama a reembolsar() directo y devuelve la respuesta cruda de Flow,
// para diagnosticar un 502 sin adivinar. Protegido con ADMIN_KEY.
router.post('/_debug_reembolso', async (req, res, next) => {
  try {
    const adminKey = req.headers['x-admin-key'];
    if (!adminKey || !process.env.ADMIN_KEY || adminKey !== process.env.ADMIN_KEY) {
      throw new AppError('No autorizado', 403);
    }
    const { pagoId, amount } = req.body;
    const pago = await prisma.pago.findUnique({ where: { id: pagoId } });
    if (!pago) throw new AppError('Pago no encontrado', 404);

    const resultado = await reembolsar({ token: pago.proveedorId, amount: amount || pago.monto, reason: 'Debug reembolso' });
    res.json({ proveedorId: pago.proveedorId, montoPago: pago.monto, resultado });
  } catch (err) { next(err); }
});

module.exports = router;
