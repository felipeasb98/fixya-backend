// Cobros y devoluciones: lo común a pagar en la página de Flow y con la tarjeta guardada.
const prisma = require('../lib/prisma');
const { confirmarPago, reembolsar, cobrarTarjeta, consultarPorOrden, anularCargo } = require('./flowService');
const { datosReembolso } = require('./reembolsosService');
const { notificarTecnico, notificarUsuario } = require('./notificacionService');
const { desglosarPagoCliente } = require('../utils/helpers');
const { AppError } = require('../utils/AppError');
const { AVISO_ACEPTAR_REEMBOLSO } = require('../utils/cancelacion');

const pesos = (n) => '$' + Math.round(n).toLocaleString('es-CL');
const urlAvisoReembolso = () =>
  `${process.env.BACKEND_URL || 'https://fixya-backend-production.up.railway.app'}/api/pagos/webhook/flow-refund`;

const tarjetaDe = (u) => (u?.flowCustomerId && u.tarjetaUltimos4 ? { marca: u.tarjetaMarca, ultimos4: u.tarjetaUltimos4 } : null);

// Devuelve plata de un pago. Lo cobrado con la tarjeta guardada, si se devuelve
// completo y a tiempo, se anula solo ("automatico"); si no, es un reembolso de
// Flow que el cliente debe aceptar por correo.
async function devolver(pago, { amount, receiverEmail }) {
  const flowOrder = pago.proveedorData?.conTarjeta ? pago.proveedorData.flowOrder : null;
  if (flowOrder && Math.round(amount) >= Math.round(pago.monto)) {
    const anulado = await anularCargo(flowOrder).catch(e => ({ ok: false, data: { message: e.message } }));
    if (anulado.ok && String(anulado.data.status) === '1') {
      return { ok: true, automatico: true, campos: { reembolsoToken: null, reembolsoEstado: 'refunded', reembolsoMonto: amount } };
    }
    console.error('[devolver] Flow no anuló el cargo, se pide reembolso', pago.id, anulado.data);
  }
  const r = await reembolsar({
    commerceTrxId: pago.id,
    tokenPago:     flowOrder ? null : pago.proveedorId,
    flowOrder,
    amount,
    receiverEmail,
    urlCallBack:   urlAvisoReembolso(),
  });
  return { ok: r.ok, automatico: false, data: r.data, campos: r.ok ? datosReembolso(r.data, amount) : {} };
}

// Deja retenido un pago que Flow da por aprobado. Devuelve false si ya estaba
// registrado. token = orden de la página de Flow (null con tarjeta guardada).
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
    if (token && actual && actual.proveedorId !== token) {
      console.error(`[PAGO DUPLICADO] pago ${pago.id} · $${pago.monto} · segunda orden aprobada: devolver`);
    }
    return false;
  }

  // Terminó de pagar una solicitud que ya se había cancelado: se devuelve completo
  if (pago.solicitud.estado === 'CANCELADO') {
    const usuario = await prisma.usuario.findUnique({ where: { id: pago.solicitud.usuarioId }, select: { email: true } });
    const devuelto = await devolver(
      { ...pago, proveedorData: resultado, proveedorId: token },
      { amount: pago.monto, receiverEmail: usuario.email },
    ).catch(() => ({ ok: false }));
    if (devuelto.ok) {
      await prisma.pago.update({ where: { id: pago.id }, data: { estado: 'REEMBOLSADO', ...devuelto.campos } });
      await notificarUsuario(io, pago.solicitud.usuarioId, {
        tipo:        'pago_devuelto',
        titulo:      'Devolución en proceso',
        cuerpo:      `La solicitud estaba cancelada: te devolvemos ${pesos(pago.monto)}.${devuelto.automatico ? '' : ' ' + AVISO_ACEPTAR_REEMBOLSO}`,
        solicitudId: pago.solicitudId,
      });
    } else {
      console.error(`[REEMBOLSO PENDIENTE] pago ${pago.id} · $${pago.monto} · pagado tras cancelar`);
    }
    return true;
  }

  // Notificar al técnico que el pago fue recibido (con lo que él recibe, nunca
  // lo que pagó el cliente)
  if (pago.solicitud.tecnicoId) {
    const esAdicional = pago.tipo === 'adicional';
    await notificarTecnico(io, pago.solicitud.tecnicoId, {
      tipo:        esAdicional ? 'pago_adicional_recibido' : 'pago_recibido',
      titulo:      esAdicional ? '💰 Pago del adicional recibido' : '💰 Pago recibido',
      cuerpo:      `El cliente pagó${esAdicional ? ' el adicional' : ''}. Tú recibes ${pesos(pago.montoTecnico)}, que se liberarán 48 horas después de que termines el trabajo.`,
      solicitudId: pago.solicitudId,
    });
  }
  return true;
}

// Crea (o actualiza) el registro del adicional aceptado, antes de cobrarlo
async function prepararPagoAdicional(solicitud) {
  if (solicitud.modTarifaEstado !== 'aceptada') {
    throw new AppError('No hay un adicional aceptado pendiente de pago', 409);
  }
  const pagoInicial = await prisma.pago.findFirst({ where: { solicitudId: solicitud.id, tipo: 'inicial' } });
  if (!pagoInicial) throw new AppError('No existe el pago inicial de esta solicitud', 409);

  const existente = await prisma.pago.findFirst({ where: { solicitudId: solicitud.id, tipo: 'adicional' } });
  // Tampoco si ya se liberó o devolvió: reabrirlo borraría ese registro
  if (existente && existente.estado !== 'PENDIENTE') throw new AppError('El adicional ya fue pagado', 409);

  const monto = Math.round((solicitud.totalFinal || 0) - pagoInicial.monto);
  if (monto <= 0) throw new AppError('No hay monto adicional pendiente de cobrar', 409);

  const comisionPct = solicitud.tecnico?.comisionPct || 10;
  const { alTecnico: montoTecnico, comision: comisionMonto } = desglosarPagoCliente(monto, comisionPct);

  return existente
    ? prisma.pago.update({
        where: { id: existente.id },
        data: { monto, comisionPct, comisionMonto, montoTecnico, metodo: 'flow', estado: 'PENDIENTE' },
      })
    : prisma.pago.create({
        data: {
          solicitudId: solicitud.id, tecnicoId: solicitud.tecnicoId,
          monto, comisionPct, comisionMonto, montoTecnico,
          metodo: 'flow', tipo: 'adicional', estado: 'PENDIENTE',
        },
      });
}

// Cobra un pago pendiente a la tarjeta guardada del cliente. Nunca cobra dos
// veces: antes revisa la orden de la página de Flow y el intento anterior.
const cobrosEnCurso = new Set(); // basta con una sola instancia del servidor

async function cobrarConTarjeta(io, pagoId) {
  const no = (mensaje, extra) => ({ ok: false, mensaje, ...extra });
  if (cobrosEnCurso.has(pagoId)) return no('El cobro ya está en curso.');
  cobrosEnCurso.add(pagoId);
  try {
    const pago = await prisma.pago.findUnique({
      where: { id: pagoId },
      include: { solicitud: { include: { usuario: true } } },
    });
    if (!pago) return no('Pago no encontrado.');
    const listo = { ok: true, monto: pago.monto };
    if (pago.estado !== 'PENDIENTE') return listo;

    const usuario = pago.solicitud.usuario;
    if (!tarjetaDe(usuario)) return no('No tienes una tarjeta guardada.', { sinTarjeta: true });

    if (pago.proveedorId) {
      const web = await confirmarPago(pago.proveedorId);
      if (web.ok) {
        await registrarPagoConfirmado(io, pago, web, pago.proveedorId);
        return listo;
      }
    }

    const previo = pago.proveedorData?.cargo;
    if (previo) {
      const estado = await consultarPorOrden(previo.commerceOrder);
      if (estado.ok && Number(estado.data.status) === 2) {
        await registrarPagoConfirmado(io, pago, resultadoCargo(previo.commerceOrder, estado.data), null);
        return listo;
      }
    }

    const intento = (previo?.intento || 0) + 1;
    const commerceOrder = `tc${pago.id.replace(/-/g, '')}${intento}`;
    await prisma.pago.updateMany({
      where: { id: pago.id, estado: 'PENDIENTE' },
      data: { proveedorData: { cargo: { commerceOrder, intento } } },
    });

    let cargo;
    try {
      cargo = await cobrarTarjeta({
        customerId: usuario.flowCustomerId,
        amount: pago.monto,
        subject: `FixYa · ${pago.tipo === 'adicional' ? 'Adicional · ' : ''}${pago.solicitud.trabajo} · ${pago.solicitud.codigo}`,
        commerceOrder,
      });
    } catch (e) {
      console.error('[cobro] sin respuesta de Flow', pago.id, e.message);
      return no('No supimos si el cobro se hizo. Espera un minuto y vuelve a intentar: antes de cobrar de nuevo lo revisamos.');
    }
    if (!cargo.ok || Number(cargo.data.status) !== 2) {
      console.error('[cobro] Flow no cobró', pago.id, JSON.stringify({ status: cargo.data.status, code: cargo.data.code, message: cargo.data.message }));
      const detalle = process.env.FLOW_ENV !== 'production' && cargo.data.message ? ` (Flow: ${cargo.data.message})` : '';
      return no('No se pudo cobrar a tu tarjeta.' + detalle);
    }

    const registrado = await registrarPagoConfirmado(io, pago, resultadoCargo(commerceOrder, cargo.data), null);
    if (!registrado) {
      // Mientras se cobraba, entró el pago por la página de Flow: se anula este cargo
      const anulado = await anularCargo(cargo.data.flowOrder).catch(() => ({ ok: false }));
      if (!anulado.ok) console.error(`[PAGO DUPLICADO] pago ${pago.id} · $${pago.monto} · cargo ${cargo.data.flowOrder}: devolver`);
    }
    return listo;
  } finally {
    cobrosEnCurso.delete(pagoId);
  }
}

// Lo que se guarda del cargo: igual que con la página de Flow, sin datos de quien paga
const resultadoCargo = (commerceOrder, d) => ({
  ok: true, status: 2, conTarjeta: true, commerceOrder,
  flowOrder: d.flowOrder, amount: d.amount,
  fecha: d.paymentData?.date, medio: d.paymentData?.media,
});

module.exports = { tarjetaDe, devolver, registrarPagoConfirmado, prepararPagoAdicional, cobrarConTarjeta };
