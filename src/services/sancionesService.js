// Aplica la escala de sanciones (utils/sanciones.js) y registra lo que decide soporte
const prisma = require('../lib/prisma');
const { notificarTecnico } = require('./notificacionService');
const { AppError } = require('../utils/AppError');
const { posibleArreglo } = require('../utils/cancelacion');
const { SUSPENSIONES, FALLAS_PARA_REVISION, esFalla, fallasVigentes, mensajeSuspendido } = require('../utils/sanciones');

const avisar = (io, tecnicoId, titulo, cuerpo, solicitudId = '') =>
  notificarTecnico(io, tecnicoId, { tipo: 'sancion', titulo, cuerpo, solicitudId });

// Una sola revisión abierta por técnico: si ya hay una, se suma el motivo
async function pedirRevision(tecnicoId, motivo, cancelacionId) {
  const abierta = await prisma.sancion.findFirst({ where: { tecnicoId, tipo: 'revision', resueltaAt: null } });
  if (!abierta) {
    await prisma.sancion.create({ data: { tecnicoId, tipo: 'revision', motivo, cancelacionId } });
  } else if (!abierta.motivo.includes(motivo)) {
    await prisma.sancion.update({ where: { id: abierta.id }, data: { motivo: `${abierta.motivo} · ${motivo}` } });
  }
}

// Se llama al registrar cada cancelación
async function aplicarEscala(io, cancelacion) {
  const { tecnicoId, solicitudId, id: cancelacionId } = cancelacion;
  if (!tecnicoId) return;
  if (posibleArreglo(cancelacion)) await pedirRevision(tecnicoId, 'Cancelación con el técnico en la puerta', cancelacionId);
  if (!esFalla(cancelacion)) return;

  const n = Math.max(1, await fallasVigentes(tecnicoId));
  const suspension = SUSPENSIONES[n];
  if (n === 1) {
    await prisma.sancion.create({ data: { tecnicoId, tipo: 'aviso', motivo: '1ª falla en 30 días', cancelacionId } });
    await avisar(io, tecnicoId, 'Aviso por una falla',
      `Quedó registrada una cancelación tardía o una llegada incumplida. Con otra en 30 días no podrás postular por ${SUSPENSIONES[2].texto}.`, solicitudId);
  } else if (n < FALLAS_PARA_REVISION) {
    const hasta = new Date(Date.now() + suspension.ms);
    await prisma.sancion.create({ data: { tecnicoId, tipo: 'suspension', motivo: `${n}ª falla en 30 días`, hasta, cancelacionId } });
    await avisar(io, tecnicoId, `Suspensión de ${suspension.texto}`,
      `Es tu ${n}ª falla en 30 días (cancelación tardía o llegada incumplida). ${mensajeSuspendido(hasta)}`, solicitudId);
  } else {
    await pedirRevision(tecnicoId, `${n} fallas en 30 días`, cancelacionId);
    await avisar(io, tecnicoId, 'Tu cuenta pasa a revisión',
      `Es tu ${n}ª falla en 30 días. Una persona de FixYa revisará tu cuenta y te avisará.`, solicitudId);
  }
}

// Lo que decide una persona de soporte: queda quién, cuándo y por qué
async function decidirSancion(io, { tecnicoId, accion, dias, nota, agente }) {
  const ahora = new Date();
  const cierre = (decision) => ({ resueltaAt: ahora, decision, decididoPor: agente });

  if (accion === 'levantar') {
    const r = await prisma.sancion.updateMany({
      where: { tecnicoId, tipo: 'suspension', resueltaAt: null, hasta: { gt: ahora } },
      data: cierre(`Levantada: ${nota}`),
    });
    if (!r.count) throw new AppError('El técnico no tiene una suspensión vigente', 409);
    await avisar(io, tecnicoId, 'Suspensión levantada', `Ya puedes volver a postular. Motivo: ${nota}`);
    return;
  }

  // El "where" evita que dos personas decidan la misma revisión
  const r = await prisma.sancion.updateMany({
    where: { tecnicoId, tipo: 'revision', resueltaAt: null },
    data: cierre(accion === 'suspender' ? `Suspendido ${dias} días: ${nota}` : `Sin sanción: ${nota}`),
  });
  if (!r.count) throw new AppError('No hay una revisión pendiente para este técnico', 409);

  if (accion === 'suspender') {
    const hasta = new Date(ahora.getTime() + dias * 24 * 60 * 60 * 1000);
    await prisma.sancion.create({
      data: { tecnicoId, tipo: 'suspension', motivo: nota, hasta, decision: `Suspendido ${dias} días`, decididoPor: agente },
    });
    await avisar(io, tecnicoId, 'Cuenta suspendida', `${mensajeSuspendido(hasta)} Motivo: ${nota}`);
  } else if (await fallasVigentes(tecnicoId) >= FALLAS_PARA_REVISION) {
    // Solo se avisa a quien supo que lo estaban revisando
    await avisar(io, tecnicoId, 'Revisión terminada', `FixYa revisó tu cuenta y no aplicará medidas. ${nota}`);
  }
}

module.exports = { aplicarEscala, decidirSancion };
