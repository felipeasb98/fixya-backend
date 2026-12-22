// Escala de sanciones al técnico (definida por el usuario 2026-12-14):
//  · falla = "No puedo ir" registrado como cancelación tardía, o "no llegó";
//  · en 30 días: 1ª aviso, 2ª sin postular 48 h, 3ª sin postular 1 semana (cumple lo ya
//    asignado), 4ª la evalúa soporte;
//  · estar en la puerta no sanciona: solo manda el caso a revisión.
const prisma = require('../lib/prisma');
const { tipoCancelacion } = require('./cancelacion');

const VENTANA_MS = 30 * 24 * 60 * 60 * 1000;
// Por número de falla: la 1ª solo avisa, la 2ª y la 3ª suspenden y desde la 4ª decide
// una persona
const SUSPENSIONES = {
  2: { ms: 48 * 60 * 60 * 1000, texto: '48 horas' },
  3: { ms: 7 * 24 * 60 * 60 * 1000, texto: '1 semana' },
};
const FALLAS_PARA_REVISION = 4;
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
const consecuenciaTexto = (n) => n >= FALLAS_PARA_REVISION ? 'FixYa revisará tu cuenta'
  : SUSPENSIONES[n] ? `no podrás postular por ${SUSPENSIONES[n].texto}`
    : 'recibirás un aviso';

const cuando = (d) => new Date(d).toLocaleString('es-CL', {
  timeZone: 'America/Santiago', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
});

// Sin fecha: soporte lo inhabilitó
const MSJ_INHABILITADO = 'Tu cuenta está inhabilitada: no puedes ponerte disponible ni tomar trabajos nuevos. Escribe a soporte desde tu perfil.';
const mensajeSuspendido = (hasta) => hasta
  ? `No puedes postular a nuevos trabajos hasta el ${cuando(hasta)}. Los que ya tienes asignados debes cumplirlos.`
  : MSJ_INHABILITADO;

// De estos técnicos, cuáles no pueden tomar trabajos nuevos ahora y hasta cuándo (null: los
// inhabilitados por soporte, sin fecha)
async function tecnicosSuspendidos(tecnicoIds, ahora = new Date()) {
  const hasta = new Map();
  if (!tecnicoIds.length) return hasta;
  const [filas, inhabilitados] = await Promise.all([
    prisma.sancion.findMany({
      where: { tecnicoId: { in: tecnicoIds }, tipo: 'suspension', resueltaAt: null, hasta: { gt: ahora } },
      select: { tecnicoId: true, hasta: true },
    }),
    prisma.tecnico.findMany({
      where: { id: { in: tecnicoIds }, inhabilitadoAt: { not: null } },
      select: { id: true },
    }),
  ]);
  for (const f of filas) {
    if (!hasta.has(f.tecnicoId) || f.hasta > hasta.get(f.tecnicoId)) hasta.set(f.tecnicoId, f.hasta);
  }
  inhabilitados.forEach(t => hasta.set(t.id, null));
  return hasta;
}

// Lo que el técnico ve en su inicio. Una revisión por estar "en la puerta" no se le muestra
async function estadoSancion(tecnicoId) {
  const [fallas, suspendidos, revision] = await Promise.all([
    fallasVigentes(tecnicoId),
    tecnicosSuspendidos([tecnicoId]),
    prisma.sancion.findFirst({ where: { tecnicoId, tipo: 'revision', resueltaAt: null } }),
  ]);
  return {
    fallas, suspendidoHasta: suspendidos.get(tecnicoId) || null, enRevision: !!revision && fallas >= FALLAS_PARA_REVISION,
    inhabilitado: suspendidos.has(tecnicoId) && suspendidos.get(tecnicoId) === null,
  };
}

module.exports = {
  VIGENTE_DESDE, SUSPENSIONES, FALLAS_PARA_REVISION, esFalla, fallasVigentes, consecuenciaTexto, mensajeSuspendido,
  MSJ_INHABILITADO, tecnicosSuspendidos, estadoSancion,
};
