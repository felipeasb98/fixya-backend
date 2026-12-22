const prisma = require('../lib/prisma');

// Un técnico lleva a la vez un solo trabajo inmediato (lo antes posible o
// emergencia). Los agendados no cuentan (decidido por el usuario 2026-12-10).
const ESTADOS_ACTIVOS = ['CONFIRMADO', 'EN_CAMINO', 'EN_TRABAJO'];
const MSJ_OCUPADO = 'Tienes un trabajo lo antes posible o de emergencia sin terminar. Por ahora solo puedes tomar trabajos agendados.';

// De estos técnicos, cuáles ya tienen un trabajo inmediato asignado
// (db: la transacción, cuando se revisa con el técnico bloqueado)
async function tecnicosOcupados(tecnicoIds, db = prisma) {
  if (!tecnicoIds.length) return new Set();
  const filas = await db.solicitud.findMany({
    where: { tecnicoId: { in: tecnicoIds }, agendado: false, estado: { in: ESTADOS_ACTIVOS } },
    select: { tecnicoId: true },
  });
  return new Set(filas.map(f => f.tecnicoId));
}

module.exports = { tecnicosOcupados, MSJ_OCUPADO };
