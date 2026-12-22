const prisma = require('../lib/prisma');
const { revisarCobroPendiente } = require('./cobrosService');
const { notificarUsuario, notificarTecnico, actualizarAvisosDeTrabajo } = require('./notificacionService');
const { PLAZO_PAGO_MIN } = require('../utils/plazos');

// Si no se puede saber si un cargo a tarjeta se hizo, se espera hasta este tope
const ESPERA_MAXIMA_MIN = 60;

// El cliente eligió técnico y no pagó a tiempo: el técnico queda libre y el pedido
// vuelve a la lista de postulantes. El intento de pago queda como "vencido": si
// después Flow lo diera por pagado, se devuelve solo (cobrosService).
async function liberarSinPago(io, s) {
  const pendiente = s.pagos.find(p => p.tipo === 'inicial' && p.estado === 'PENDIENTE');
  if (pendiente) {
    const cobro = await revisarCobroPendiente(io, { ...pendiente, solicitud: s });
    if (cobro === 'pagado') return;
    if (cobro === 'sin-saber' && Date.now() - s.elegidoAt.getTime() < ESPERA_MAXIMA_MIN * 60 * 1000) return;
  }

  const postulantes = await prisma.postulacion.count({ where: { solicitudId: s.id } });
  const liberada = await prisma.$transaction(async (tx) => {
    // El "where" no pisa un pago o una cancelación recién hechos
    const r = await tx.solicitud.updateMany({
      where: { id: s.id, estado: 'CONFIRMADO', elegidoAt: s.elegidoAt, pagos: { none: { escrowAt: { not: null } } } },
      data: { tecnicoId: null, elegidoAt: null, estado: postulantes ? 'CON_POSTULANTES' : 'PENDIENTE' },
    });
    if (!r.count) return false;
    await tx.pago.updateMany({ where: { solicitudId: s.id, tipo: 'inicial', estado: 'PENDIENTE' }, data: { tipo: 'vencido' } });
    await tx.postulacion.updateMany({ where: { solicitudId: s.id, tecnicoId: s.tecnicoId }, data: { estado: 'pendiente' } });
    return true;
  });
  if (!liberada) return;
  await actualizarAvisosDeTrabajo(s.id); // vuelve a estar disponible

  await notificarUsuario(io, s.usuarioId, {
    tipo: 'plazo_pago_vencido',
    titulo: 'Se venció el plazo para pagar',
    cuerpo: `No se recibió el pago de "${s.trabajo}" en ${PLAZO_PAGO_MIN} minutos. No se te cobró nada: elige de nuevo un técnico.`,
    solicitudId: s.id,
  });
  await notificarTecnico(io, s.tecnicoId, {
    tipo: 'plazo_pago_vencido',
    titulo: 'El cliente no pagó a tiempo',
    cuerpo: `Quedas libre: "${s.trabajo}" ya no está asignado a ti.`,
    solicitudId: s.id,
  });
  console.log(`[PlazoPago] Solicitud ${s.id} liberada: sin pago en ${PLAZO_PAGO_MIN} min`);
}

// Se llama cada minuto desde index.js
async function liberarElegidosSinPago(io) {
  try {
    const limite = new Date(Date.now() - PLAZO_PAGO_MIN * 60 * 1000);
    const vencidas = await prisma.solicitud.findMany({
      where: { estado: 'CONFIRMADO', elegidoAt: { lte: limite }, pagos: { none: { escrowAt: { not: null } } } },
      include: { pagos: true },
    });
    for (const s of vencidas) {
      // Una falla de Flow en un pedido no frena a los demás
      await liberarSinPago(io, s).catch(err => console.error('[PlazoPago] Solicitud', s.id, err.message));
    }
  } catch (err) {
    console.error('[PlazoPago] Error:', err.message);
  }
}

module.exports = { liberarElegidosSinPago };
