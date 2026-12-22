const prisma = require('../lib/prisma');

// Un aviso de "Nuevo trabajo" vale solo mientras ese pedido se pueda tomar
const ABIERTOS = ['PENDIENTE', 'CON_POSTULANTES'];

// Revisa los avisos de trabajo nuevo de un técnico. Borra los de pedidos cancelados o ya
// pagados, y devuelve los que solo hay que ocultar: el cliente eligió técnico y aún no
// paga, así que si no paga a tiempo el pedido vuelve a estar disponible.
async function revisarAvisosDeTrabajo(tecnicoId) {
  const avisos = await prisma.notificacion.findMany({
    where: { destinoId: tecnicoId, tipo: 'nueva_solicitud' },
    select: { id: true, data: true },
  });
  const solicitudIds = [...new Set(avisos.map(a => a.data?.solicitudId).filter(Boolean))];
  if (!solicitudIds.length) return [];

  const pedidos = await prisma.solicitud.findMany({
    where: { id: { in: solicitudIds } },
    select: { id: true, estado: true, pagos: { where: { escrowAt: { not: null } }, select: { id: true } } },
  });
  const porId = new Map(pedidos.map(p => [p.id, p]));

  const borrar = [];
  const ocultar = [];
  for (const aviso of avisos) {
    const solicitudId = aviso.data?.solicitudId;
    if (!solicitudId) continue; // no se sabe de qué pedido es: se deja
    const pedido = porId.get(solicitudId);
    if (pedido && ABIERTOS.includes(pedido.estado)) continue;
    if (pedido && pedido.estado === 'CONFIRMADO' && !pedido.pagos.length) ocultar.push(aviso.id);
    else borrar.push(aviso.id);
  }
  if (borrar.length) await prisma.notificacion.deleteMany({ where: { id: { in: borrar } } });
  return ocultar;
}

module.exports = { revisarAvisosDeTrabajo };
