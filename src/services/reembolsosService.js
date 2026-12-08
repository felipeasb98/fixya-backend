const prisma = require('../lib/prisma');
const { consultarReembolso } = require('./flowService');
const { notificarUsuario } = require('./notificacionService');

// Flow no devuelve la plata al crear la orden: le manda un correo al cliente, que debe
// aceptarla. Aquí se sigue ese estado: created → accepted → refunded (o rejected / canceled).
const ABIERTOS = ['created', 'accepted'];
const ESTADOS = [...ABIERTOS, 'refunded', 'rejected', 'canceled'];

const pesos = (n) => '$' + Math.round(n).toLocaleString('es-CL');

// Campos para guardar en el pago a partir de la respuesta de refund/create
function datosReembolso(respuesta, monto) {
  return {
    reembolsoToken: respuesta?.token || null,
    reembolsoEstado: ESTADOS.includes(respuesta?.status) ? respuesta.status : 'created',
    reembolsoMonto: monto,
  };
}

// Pregunta a Flow el estado real de la devolución de un pago y lo guarda
async function revisarReembolso(io, pago) {
  const { ok, data } = await consultarReembolso(pago.reembolsoToken);
  if (!ok || !ESTADOS.includes(data.status)) {
    console.error('[reembolsos] Respuesta inesperada de Flow', pago.id, data?.code, data?.message, data?.status);
    return;
  }
  if (data.status === pago.reembolsoEstado) return;

  // Solo una revisión avisa, aunque coincidan el aviso de Flow y la revisión periódica
  const cambio = await prisma.pago.updateMany({
    where: { id: pago.id, reembolsoEstado: pago.reembolsoEstado },
    data: { reembolsoEstado: data.status },
  });
  if (cambio.count === 0) return;
  console.log(`[reembolsos] pago ${pago.id}: ${pago.reembolsoEstado} → ${data.status}`);
  if (data.status === 'accepted') return;

  const completado = data.status === 'refunded';
  if (!completado) {
    console.error(`[REEMBOLSO PENDIENTE] pago ${pago.id} · $${pago.reembolsoMonto} · Flow: ${data.status}`);
  }
  const solicitud = await prisma.solicitud.findUnique({
    where: { id: pago.solicitudId },
    select: { usuarioId: true, trabajo: true },
  });
  await notificarUsuario(io, solicitud.usuarioId, {
    tipo: 'reembolso_actualizado',
    titulo: completado ? 'Devolución completada' : 'La devolución no se completó',
    cuerpo: completado
      ? `Flow completó la devolución de ${pesos(pago.reembolsoMonto)} de "${solicitud.trabajo}".`
      : `La devolución de ${pesos(pago.reembolsoMonto)} de "${solicitud.trabajo}" fue rechazada o venció. Escríbenos por soporte.`,
    solicitudId: pago.solicitudId,
  });
}

// Respaldo del aviso de Flow: se llama por intervalo desde index.js
async function revisarReembolsosAbiertos(io) {
  try {
    const pagos = await prisma.pago.findMany({
      where: { reembolsoToken: { not: null }, reembolsoEstado: { in: ABIERTOS } },
    });
    for (const pago of pagos) {
      await revisarReembolso(io, pago).catch(e => console.error('[reembolsos]', pago.id, e.message));
    }
  } catch (err) {
    console.error('[revisarReembolsosAbiertos] Error:', err.message);
  }
}

module.exports = { datosReembolso, revisarReembolso, revisarReembolsosAbiertos };
