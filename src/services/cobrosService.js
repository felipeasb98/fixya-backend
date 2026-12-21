// Cobros y devoluciones: lo común a pagar en la página de Flow y con la tarjeta guardada.
const prisma = require('../lib/prisma');
const { confirmarPago, reembolsar, cobrarTarjeta, consultarPorOrden, anularCargo } = require('./flowService');
const { datosReembolso } = require('./reembolsosService');
const { notificarTecnico, notificarUsuario } = require('./notificacionService');
const { desglosarPagoCliente } = require('../utils/helpers');
const { AppError } = require('../utils/AppError');
const { AVISO_ACEPTAR_REEMBOLSO, anulable } = require('../utils/cancelacion');

const pesos = (n) => '$' + Math.round(n).toLocaleString('es-CL');
const urlAvisoReembolso = () =>
  `${process.env.BACKEND_URL || 'https://fixya-backend-production.up.railway.app'}/api/pagos/webhook/flow-refund`;

const tarjetaDe = (u) => (u?.flowCustomerId && u.tarjetaUltimos4 ? { marca: u.tarjetaMarca, ultimos4: u.tarjetaUltimos4 } : null);

// Anula completo un cargo a tarjeta. false si Flow no lo hizo
async function anular(flowOrder) {
  const r = await anularCargo(flowOrder).catch(e => ({ ok: false, data: { message: e.message } }));
  const hecho = r.ok && String(r.data.status) === '1';
  if (!hecho) console.error('[anular] Flow no anuló el cargo', flowOrder, r.data);
  return hecho;
}

// Cobra a la tarjeta guardada lo que se retiene (cargo de visita). Devuelve lo que
// se guarda del cargo, o null si no se cobró.
async function cobrarAparte(pago, monto, { customerId, subject }) {
  const commerceOrder = `cv${pago.id.replace(/-/g, '')}${Date.now().toString(36).slice(-4)}`;
  const pagado = (r) => r.ok && Number(r.data.status) === 2;
  try {
    const cargo = await cobrarTarjeta({ customerId, amount: monto, subject, commerceOrder });
    if (pagado(cargo)) return resultadoCargo(commerceOrder, cargo.data);
    console.error('[cargo de visita] Flow no cobró', pago.id, cargo.data);
  } catch (e) {
    // Sin respuesta: puede haberse cobrado igual
    const estado = await consultarPorOrden(commerceOrder).catch(() => null);
    if (estado && pagado(estado)) return resultadoCargo(commerceOrder, estado.data);
    console.error(`[CARGO SIN CONFIRMAR] pago ${pago.id} · $${monto} · orden ${commerceOrder}: revisar en Flow`, e.message);
  }
  return null;
}

// Devuelve plata de un pago. Lo cobrado con la tarjeta guardada se anula solo
// ("automatico") si es a tiempo: completo, o completo cobrando aparte lo que se
// retiene ("aparte"). Si no, es un reembolso de Flow que el cliente debe aceptar
// por correo.
async function devolver(pago, { amount, receiverEmail, aparte }) {
  const flowOrder = pago.proveedorData?.conTarjeta ? pago.proveedorData.flowOrder : null;
  const anulado = (extra) => ({
    ok: true, automatico: true,
    campos: { reembolsoToken: null, reembolsoEstado: 'refunded', reembolsoMonto: amount, ...extra },
  });
  let pedir = amount; // lo que se pide como reembolso si no se puede anular
  let extra = {};
  if (flowOrder && Math.round(amount) >= Math.round(pago.monto)) {
    if (await anular(flowOrder)) return anulado();
  } else if (flowOrder && aparte && anulable(pago)) {
    const cargo = await cobrarAparte(pago, pago.monto - amount, aparte);
    if (cargo) {
      const proveedorData = { ...pago.proveedorData, cargoVisita: cargo };
      if (await anular(flowOrder)) return anulado({ proveedorData });
      if (!await anular(cargo.flowOrder)) {
        // Lo retenido ya quedó cobrado aparte: se devuelve el original completo
        pedir = pago.monto;
        extra = { proveedorData };
      }
    }
  }
  const r = await reembolsar({
    commerceTrxId: pago.id,
    tokenPago:     flowOrder ? null : pago.proveedorId,
    flowOrder,
    amount:        pedir,
    receiverEmail,
    urlCallBack:   urlAvisoReembolso(),
  });
  if (!r.ok && extra.proveedorData) {
    console.error(`[REEMBOLSO PENDIENTE] pago ${pago.id} · $${pedir} · el cargo de visita ya se cobró aparte`);
  }
  return { ok: r.ok, automatico: false, data: r.data, campos: r.ok ? { ...datosReembolso(r.data, pedir), ...extra } : {} };
}

// El plazo para pagar había vencido y la plata llegó igual: se devuelve completa.
// El pago no queda con escrowAt, así no cuenta como pagado en ninguna parte.
async function devolverFueraDePlazo(io, pago, resultado, token) {
  // Primero se toma el registro: dos avisos a la vez no devuelven dos veces
  const tomado = await prisma.pago.updateMany({
    where: { id: pago.id, estado: 'PENDIENTE' },
    data: { estado: 'REEMBOLSADO', proveedorData: resultado, proveedorId: token },
  });
  if (!tomado.count) return 'vencido';

  const usuario = await prisma.usuario.findUnique({ where: { id: pago.solicitud.usuarioId }, select: { email: true } });
  const devuelto = await devolver(
    { ...pago, proveedorData: resultado, proveedorId: token },
    { amount: pago.monto, receiverEmail: usuario.email },
  ).catch(() => ({ ok: false }));
  if (!devuelto.ok) {
    await prisma.pago.update({ where: { id: pago.id }, data: { estado: 'PENDIENTE' } });
    console.error(`[REEMBOLSO PENDIENTE] pago ${pago.id} · $${pago.monto} · pagado fuera de plazo`);
    return 'vencido';
  }
  await prisma.pago.update({ where: { id: pago.id }, data: devuelto.campos });
  await notificarUsuario(io, pago.solicitud.usuarioId, {
    tipo:        'pago_devuelto',
    titulo:      'Devolución en proceso',
    cuerpo:      `El plazo para pagar ya había vencido: te devolvemos ${pesos(pago.monto)}.${devuelto.automatico ? '' : ' ' + AVISO_ACEPTAR_REEMBOLSO}`,
    solicitudId: pago.solicitudId,
  });
  return 'vencido';
}

// Deja retenido un pago que Flow da por aprobado. Devuelve false si ya estaba
// registrado y 'vencido' si llegó fuera de plazo. token = orden de la página de
// Flow (null con tarjeta guardada).
async function registrarPagoConfirmado(io, pago, resultado, token) {
  // Flow puede repetir el aviso: un pago ya retenido, liberado o devuelto no
  // retrocede. El "where" por estado impide registrarlo dos veces a la vez.
  const tomado = await prisma.pago.updateMany({
    where: { id: pago.id, estado: 'PENDIENTE', tipo: { not: 'vencido' } },
    data: { estado: 'EN_ESCROW', escrowAt: new Date(), proveedorData: resultado, proveedorId: token },
  });
  if (tomado.count === 0) {
    const actual = await prisma.pago.findUnique({ where: { id: pago.id }, include: { solicitud: true } });
    if (actual?.tipo === 'vencido' && actual.estado === 'PENDIENTE') {
      return devolverFueraDePlazo(io, actual, resultado, token);
    }
    // Otra orden del mismo pago también se aprobó: el cliente pagó dos veces
    if (token && actual && actual.proveedorId !== token) {
      console.error(`[PAGO DUPLICADO] pago ${pago.id} · $${pago.monto} · segunda orden aprobada: devolver`);
    }
    return false;
  }

  // Flow informa cuánto cobró (texto entero, p. ej. "28050"). Si no es lo que se esperaba
  // solo se avisa en el log: devolver o cobrar la diferencia es a mano (devolver sola la plata
  // dejaría el pedido como "ya pagado", sin forma de volver a pagarlo)
  const cobrado = Number(resultado?.amount);
  if (Number.isFinite(cobrado) && cobrado > 0 && Math.round(cobrado) !== Math.round(pago.monto)) {
    console.error(`[PAGO MONTO DISTINTO] pago ${pago.id} · se esperaba $${Math.round(pago.monto)} · Flow cobró $${Math.round(cobrado)}: revisar`);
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
  // Con un reclamo abierto, o resuelto devolviendo plata, ya no se cobra
  if (solicitud.disputaEstado === 'abierta' || String(solicitud.disputaResolucion || '').startsWith('reembolso')) {
    throw new AppError('Este trabajo tiene un reclamo: no hay adicional por pagar', 409);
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

// ¿La plata de un pago pendiente ya entró? Si entró, la deja registrada.
// 'sin-saber': hay un cargo en curso o Flow no responde por un intento anterior.
async function revisarCobroPendiente(io, pago) {
  if (cobrosEnCurso.has(pago.id)) return 'sin-saber';
  if (pago.proveedorId) {
    const web = await confirmarPago(pago.proveedorId);
    if (web.ok) {
      await registrarPagoConfirmado(io, pago, web, pago.proveedorId);
      return 'pagado';
    }
  }
  const previo = pago.proveedorData?.cargo;
  if (previo) {
    const estado = await consultarPorOrden(previo.commerceOrder).catch(() => ({ ok: false }));
    if (!estado.ok) return 'sin-saber';
    if (Number(estado.data.status) === 2) {
      await registrarPagoConfirmado(io, pago, resultadoCargo(previo.commerceOrder, estado.data), null);
      return 'pagado';
    }
  }
  return 'sin-pago';
}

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

    if (pago.tipo === 'vencido') return no('Se venció el plazo para pagar. Elige de nuevo un técnico.');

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
    // El plazo venció mientras se cobraba: ya quedó devuelto
    if (registrado === 'vencido') return no('Se venció el plazo para pagar: el cobro se te devuelve.');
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

module.exports = { tarjetaDe, devolver, registrarPagoConfirmado, revisarCobroPendiente, prepararPagoAdicional, cobrarConTarjeta };
