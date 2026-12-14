// Escala de sanciones al técnico (aprobada por el usuario 2026-12-14):
//  · falla = "No puedo ir" registrado como cancelación tardía, o "no llegó";
//  · en 30 días: 1ª aviso, 2ª sin postular 48 h (cumple lo ya asignado), 3ª la revisa una persona;
//  · estar en la puerta no sanciona: solo manda el caso a revisión.
const prisma = require('../lib/prisma');
const { tipoCancelacion } = require('./cancelacion');

const VENTANA_MS = 30 * 24 * 60 * 60 * 1000;
const SUSPENSION_MS = 48 * 60 * 60 * 1000;
// Desde cuándo rige la escala: lo anterior no cuenta
const VIGENTE_DESDE = new Date('2026-12-14T00:00:00-03:00');

const esFalla = (c) => {
  const tipo = tipoCancelacion(c);
  return tipo === 'no_llego' || (tipo === 'tecnico' && !!c.tardia);
};

const inicioVentana = (ahora = new Date()) => new Date(Math.max(ahora - VENTANA_MS, VIGENTE_DESDE));

async function fallasVigentes(tecnicoId, ahora = new Date()) {
  const filas = await prisma.cancelacion.findMany({ where: { tecnicoId, createdAt: { gte: inicioVentana(ahora) } } });
  return filas.filter(esFalla).length;
}

// Lo que pasa si la falla número "n" de los últimos 30 días es esta
const consecuenciaTexto = (n) => n === 1 ? 'recibirás un aviso'
  : n === 2 ? 'no podrás postular por 48 horas'
    : 'FixYa revisará tu cuenta';

const cuando = (d) => new Date(d).toLocaleString('es-CL', {
  timeZone: 'America/Santiago', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
});

const mensajeSuspendido = (hasta) =>
  `No puedes postular a nuevos trabajos hasta el ${cuando(hasta)}. Los que ya tienes asignados debes cumplirlos.`;

// De estos técnicos, cuáles no pueden postular ahora y hasta cuándo
async function tecnicosSuspendidos(tecnicoIds, ahora = new Date()) {
  const hasta = new Map();
  if (!tecnicoIds.length) return hasta;
  const filas = await prisma.sancion.findMany({
    where: { tecnicoId: { in: tecnicoIds }, tipo: 'suspension', resueltaAt: null, hasta: { gt: ahora } },
    select: { tecnicoId: true, hasta: true },
  });
  for (const f of filas) {
    if (!hasta.has(f.tecnicoId) || f.hasta > hasta.get(f.tecnicoId)) hasta.set(f.tecnicoId, f.hasta);
  }
  return hasta;
}

// Lo que el técnico ve en su inicio. Una revisión por estar "en la puerta" no se le muestra
async function estadoSancion(tecnicoId) {
  const [fallas, suspendidos, revision] = await Promise.all([
    fallasVigentes(tecnicoId),
    tecnicosSuspendidos([tecnicoId]),
    prisma.sancion.findFirst({ where: { tecnicoId, tipo: 'revision', resueltaAt: null } }),
  ]);
  return { fallas, suspendidoHasta: suspendidos.get(tecnicoId) || null, enRevision: !!revision && fallas >= 3 };
}

module.exports = {
  VIGENTE_DESDE, SUSPENSION_MS, esFalla, fallasVigentes, consecuenciaTexto, mensajeSuspendido,
  tecnicosSuspendidos, estadoSancion,
};
