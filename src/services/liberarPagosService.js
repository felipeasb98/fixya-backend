const prisma = require('../lib/prisma');
const { notificarTecnico, notificarUsuario } = require('./notificacionService');

// M.O. se libera al técnico 48 hrs después de que termina el trabajo, lo confirme
// o no el cliente. Un reclamo detiene la liberación.
const PLAZO_LIBERACION_HORAS = 48;

// ─────────────────────────────────────────────
// Da por confirmados los trabajos que el cliente dejó
// sin respuesta todo el plazo. Un reclamo deja la
// solicitud en DISPUTADO, así que no entra aquí.
// ─────────────────────────────────────────────
async function confirmarSinRespuesta(io, limite) {
  const vencidas = await prisma.solicitud.findMany({
    where: {
      estado: 'ESPERANDO_CONF',
      trabajoFinAt: { lte: limite },
      pagos: { some: { estado: 'EN_ESCROW' } },
    },
  });

  for (const solicitud of vencidas) {
    // El "where" por estado no pisa una confirmación o un reclamo recién hechos
    const tomada = await prisma.solicitud.updateMany({
      where: { id: solicitud.id, estado: 'ESPERANDO_CONF' },
      data: { estado: 'COMPLETADO', confirmacionAutomaticaAt: new Date() },
    });
    if (tomada.count === 0) continue;

    await notificarUsuario(io, solicitud.usuarioId, {
      tipo: 'confirmacion_automatica',
      titulo: 'Trabajo dado por confirmado',
      cuerpo: `Pasaron ${PLAZO_LIBERACION_HORAS} horas sin respuesta sobre "${solicitud.trabajo}": el pago se liberó al técnico.`,
      solicitudId: solicitud.id,
    });
  }
}

// ─────────────────────────────────────────────
// Libera automáticamente los pagos en escrow de
// trabajos cuyo plazo ya venció. Se llama por
// intervalo desde index.js — no requiere cron externo
// porque el backend es un proceso Node persistente.
// Es la única vía de liberación, aparte de soporte
// al resolver una disputa.
// ─────────────────────────────────────────────
async function liberarPagosVencidos(io) {
  try {
    const limite = new Date(Date.now() - PLAZO_LIBERACION_HORAS * 60 * 60 * 1000);

    await confirmarSinRespuesta(io, limite);

    const pagos = await prisma.pago.findMany({
      where: {
        estado: 'EN_ESCROW',
        solicitud: {
          estado: { not: 'DISPUTADO' },
          trabajoFinAt: { lte: limite },
          // Confirmado por el cliente o por vencimiento del plazo
          OR: [
            { clienteConfirmoAt: { not: null } },
            { confirmacionAutomaticaAt: { not: null } },
          ],
        },
      },
      include: { solicitud: true },
    });

    for (const pago of pagos) {
      await prisma.pago.update({
        where: { id: pago.id },
        data: { estado: 'LIBERADO', liberadoAt: new Date() },
      });

      // trabajosCompletados solo cuenta una vez por solicitud —
      // no incrementar de nuevo si además hay un pago 'adicional'
      if (pago.tipo === 'inicial') {
        await prisma.tecnico.update({
          where: { id: pago.tecnicoId },
          data: { trabajosCompletados: { increment: 1 } },
        });
      }

      await notificarTecnico(io, pago.tecnicoId, {
        tipo: 'pago_liberado',
        titulo: '💰 ¡Pago liberado!',
        cuerpo: `Tu pago de $${Math.round(pago.montoTecnico).toLocaleString('es-CL')} quedó liberado. Te lo transferiremos a tu cuenta registrada.`,
        solicitudId: pago.solicitudId,
      });
    }

    if (pagos.length > 0) {
      console.log(`[liberarPagosVencidos] ${pagos.length} pago(s) liberado(s) automáticamente`);
    }
  } catch (err) {
    console.error('[liberarPagosVencidos] Error:', err.message);
  }
}

module.exports = { liberarPagosVencidos, PLAZO_LIBERACION_HORAS };
