// Inhabilitar a un técnico (soporte). Si tiene trabajos en curso queda programado: no toma
// trabajos nuevos, termina los que tiene y después se inhabilita solo (decidido por el
// usuario 2026-12-22).
const prisma = require('../lib/prisma');
const { olvidarSesion } = require('../utils/sesiones');

const TRABAJOS_EN_CURSO = ['CONFIRMADO', 'EN_CAMINO', 'EN_TRABAJO'];

// Las sesiones (API, renovación y socket) dejan de valer
function cerrarAccesoTecnico(io, id) {
  olvidarSesion('tecnico', id);
  io?.in('tecnico:' + id).disconnectSockets(true);
}

// Sus ofertas abiertas dejan de mostrarse: el cliente ya no puede elegirlo
const borrarOfertasAbiertas = (tecnicoId) => prisma.postulacion.deleteMany({
  where: { tecnicoId, estado: 'pendiente', solicitud: { estado: { in: ['PENDIENTE', 'CON_POSTULANTES'] } } },
});

// Inhabilita ahora. Con `soloProgramado`, solo si nadie anuló la programación entretanto
async function inhabilitar(io, tecnicoId, motivo, { soloProgramado = false } = {}) {
  const ahora = new Date();
  const r = await prisma.tecnico.updateMany({
    where: { id: tecnicoId, ...(soloProgramado && { inhabilitarPendienteAt: { not: null } }) },
    data: {
      activo: false, disponible: false, inhabilitadoAt: ahora, inhabilitadoMotivo: motivo,
      inhabilitarPendienteAt: null, sesionesDesde: ahora, fcmToken: null,
    },
  });
  if (!r.count) return false;
  await borrarOfertasAbiertas(tecnicoId);
  cerrarAccesoTecnico(io, tecnicoId);
  return true;
}

// Cada minuto desde index.js: los programados que ya terminaron lo que tenían
async function inhabilitarPendientes(io) {
  try {
    const programados = await prisma.tecnico.findMany({
      where: { inhabilitarPendienteAt: { not: null }, activo: true },
      select: { id: true, inhabilitadoMotivo: true },
    });
    for (const t of programados) {
      const enCurso = await prisma.solicitud.count({ where: { tecnicoId: t.id, estado: { in: TRABAJOS_EN_CURSO } } });
      if (enCurso) continue;
      if (await inhabilitar(io, t.id, t.inhabilitadoMotivo, { soloProgramado: true })) {
        console.log(`[AUDIT] técnico ${t.id} inhabilitado al terminar sus trabajos: ${t.inhabilitadoMotivo}`);
      }
    }
  } catch (err) {
    console.error('[Inhabilitacion] Error:', err.message);
  }
}

module.exports = { TRABAJOS_EN_CURSO, cerrarAccesoTecnico, borrarOfertasAbiertas, inhabilitar, inhabilitarPendientes };
