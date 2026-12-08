const prisma = require('../lib/prisma');
const { notificarUsuario, notificarTecnico } = require('./notificacionService');
const { enviarEmail } = require('./emailService');

// Soporte tiene que responder cada ajuste de tarifa. Si pasan 15 minutos sin
// respuesta se salta la revisión y se le pregunta directo al cliente
// (decidido por el usuario el 2026-12-08).
const PLAZO_REVISION_MIN = 15;
// Queda en tarifaDecididoPorNombre; la app y el panel lo reconocen por este texto
const SIN_REVISION = 'Sin respuesta de soporte';

const escapar = (s) => String(s == null ? '' : s)
  .replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// Correo al agente asignado y a los administradores. Nunca frena el envío del
// ajuste: si el correo falla queda en el log. Sin dominio propio, Resend solo
// entrega a la dirección dueña de la cuenta.
async function avisarSoporteAjuste(solicitud) {
  try {
    const cuentas = await prisma.soporte.findMany({
      where: { activo: true, OR: [{ esAdmin: true }, { id: solicitud.asignadoAId || '' }] },
      select: { email: true },
    });
    const frontendUrl = process.env.FRONTEND_APP_URL || 'https://felipeasb98.github.io/fixya-app';
    const panel = `${frontendUrl}/soporte.html`;
    const html = `
      <div style="font-family:Arial,sans-serif;max-width:480px;margin:0 auto;color:#1a1a1a;">
        <h2 style="margin-bottom:4px;">FixYa · Soporte</h2>
        <p>Hay un ajuste de tarifa por revisar: <strong>${escapar(solicitud.trabajo)}</strong> (${escapar(solicitud.codigo)}).</p>
        <p>Motivo del técnico: ${escapar(solicitud.motivoModTarifa)}</p>
        <p>Tienes <strong>${PLAZO_REVISION_MIN} minutos</strong>. Después se le pregunta directo al cliente.</p>
        <p style="margin:24px 0;"><a href="${panel}" style="background:#00E5A0;color:#05120A;padding:12px 20px;border-radius:8px;text-decoration:none;font-weight:bold;">Abrir el panel de soporte</a></p>
      </div>`;

    for (const { email } of cuentas) {
      try {
        await enviarEmail({ to: email, subject: `Ajuste de tarifa por revisar — ${solicitud.codigo}`, html });
      } catch (err) {
        console.error('[AvisoAjuste] No se pudo enviar un correo a soporte:', err.message);
      }
    }
  } catch (err) {
    console.error('[AvisoAjuste] Error:', err.message);
  }
}

// Se llama cada minuto desde index.js
async function enviarAjustesSinRevision(io) {
  try {
    const limite = new Date(Date.now() - PLAZO_REVISION_MIN * 60 * 1000);
    // Mientras está en revisión, modTarifaAt es la hora en que lo envió el técnico
    const vencidas = await prisma.solicitud.findMany({
      where: { modTarifaEstado: 'pendiente_revision', estado: 'EN_TRABAJO', modTarifaAt: { lte: limite } },
    });

    for (const solicitud of vencidas) {
      // El "where" por estado no pisa una decisión de soporte recién tomada
      const tomada = await prisma.solicitud.updateMany({
        where: { id: solicitud.id, modTarifaEstado: 'pendiente_revision', estado: 'EN_TRABAJO' },
        data: {
          modTarifaEstado: 'pendiente',
          modTarifaAt: new Date(), // desde aquí corren los 10 min del cliente
          tarifaDecididoPorId: null,
          tarifaDecididoPorNombre: SIN_REVISION,
          tarifaDecididoAt: new Date(),
        },
      });
      if (tomada.count === 0) continue;

      await notificarUsuario(io, solicitud.usuarioId, {
        tipo: 'mod_tarifa',
        titulo: 'Cambio de tarifa solicitado ⚠️',
        cuerpo: `Tu técnico encontró una complicación. ¿Deseas pagar el cambio de tarifa? Nuevo total estimado: $${Math.round(solicitud.totalFinal || 0).toLocaleString('es-CL')}`,
        solicitudId: solicitud.id,
      });
      await notificarTecnico(io, solicitud.tecnicoId, {
        tipo: 'tarifa_sin_revision',
        titulo: 'Tu ajuste pasó al cliente',
        cuerpo: 'FixYa no alcanzó a revisarlo: le preguntamos directo al cliente, que tiene 10 minutos para responder.',
        solicitudId: solicitud.id,
      });
      console.log(`[AjustesSinRevision] Solicitud ${solicitud.id} enviada al cliente sin revisión de soporte`);
    }
  } catch (err) {
    console.error('[AjustesSinRevision] Error:', err.message);
  }
}

module.exports = { enviarAjustesSinRevision, avisarSoporteAjuste, PLAZO_REVISION_MIN, SIN_REVISION };
