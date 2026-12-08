const prisma = require('../lib/prisma');

// Solicitudes que este técnico no puede ver ni tomar: las copias que se volvieron a
// publicar de un trabajo que él canceló (y las copias de esas copias, si volvió a pasar).
async function solicitudesVetadas(tecnicoId) {
  const canceladas = await prisma.cancelacion.findMany({
    where: { canceladoPor: 'tecnico', autorId: tecnicoId },
    select: { solicitudId: true },
  });
  const vetadas = new Set();
  let ids = canceladas.map(c => c.solicitudId);
  while (ids.length) {
    const filas = await prisma.solicitud.findMany({
      where: { id: { in: ids }, reemplazadaPorId: { not: null } },
      select: { reemplazadaPorId: true },
    });
    ids = filas.map(f => f.reemplazadaPorId).filter(id => !vetadas.has(id));
    ids.forEach(id => vetadas.add(id));
  }
  return [...vetadas];
}

// Técnicos que cancelaron esta solicitud o alguna de las originales de las que viene
async function tecnicosQueCancelaron(solicitudId) {
  const tecnicos = [];
  const vistas = new Set();
  let actual = solicitudId;
  while (actual && !vistas.has(actual)) {
    vistas.add(actual);
    const c = await prisma.cancelacion.findFirst({ where: { solicitudId: actual, canceladoPor: 'tecnico' } });
    if (c) tecnicos.push(c.autorId);
    const anterior = await prisma.solicitud.findFirst({ where: { reemplazadaPorId: actual }, select: { id: true } });
    actual = anterior?.id;
  }
  return tecnicos;
}

module.exports = { solicitudesVetadas, tecnicosQueCancelaron };
