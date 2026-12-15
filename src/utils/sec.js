// Certificación SEC de los técnicos: trabajos que la exigen y si está vigente.
const { AppError } = require('./AppError');
const { esDocumentoPrivado } = require('./documentos');

// Fecha de vencimiento que declara el técnico (AAAA-MM-DD): vigente hoy y a lo más 10 años
function fechaVencimientoSec(valor, ahora = new Date()) {
  const venc = new Date(valor + 'T23:59:59');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(valor || '') || isNaN(venc)) throw new AppError('Indica hasta cuándo es válido tu certificado SEC', 422);
  if (venc <= ahora) throw new AppError('Ese certificado ya está vencido. Sube uno vigente.', 422);
  if (venc.getTime() - ahora.getTime() > 10 * 365 * 24 * 3600 * 1000) throw new AppError('La fecha de vencimiento no es válida', 422);
  return venc;
}

// Trabajos que solo pueden tomar técnicos con certificación SEC vigente
// Toda la electricidad exige SEC (decidido por el usuario 2026-12-15). Los de gas
// no están en el catálogo de la app todavía: quedan listos para cuando se agreguen.
const TRABAJOS_SEC = [
  'Enchufe que no funciona',
  'Interruptor malo',
  'Cambio de luminaria',
  'Instalación de lámpara',
  'Instalación de timbre o citófono simple',
  'Corte parcial de luz en zona específica',
  'Problema con automático (breaker)',
  'Diagnóstico eléctrico (sin obras)',
  'Instalación calefont', 'Instalación de termostato',
  'Cambio de caldera', 'Instalación de cañería',
];

// Rubros que exigen SEC completos. El servidor acepta el nombre del trabajo tal como
// lo manda la app: mirando solo el nombre, renombrar un trabajo eléctrico saltaba la exigencia.
const RUBROS_SEC = ['electricidad'];

const requiereSec = (trabajo, rubroNombre) => TRABAJOS_SEC.includes(trabajo) || RUBROS_SEC.includes(rubroNombre);

// Vigente = aprobada por soporte y sin vencer. (Antes solo se miraba
// secVerificado y una certificación vencida seguía habilitando los trabajos.)
function secVigente(t, ahora = new Date()) {
  return !!(t && t.secVerificado && (!t.secVencimiento || new Date(t.secVencimiento) > ahora));
}

// Estado para mostrar en la app: ninguno | pendiente | aprobado | rechazado | vencido
function estadoSec(t, ahora = new Date()) {
  const tiene = t.secDocUrl || t.secEstado || t.secVerificado;
  if (!tiene) return { estado: 'ninguno' };
  let estado = t.secEstado || (t.secVerificado ? 'aprobado' : 'pendiente'); // filas anteriores sin secEstado
  if (estado === 'aprobado' && t.secVencimiento && new Date(t.secVencimiento) <= ahora) estado = 'vencido';
  return {
    estado,
    vencimiento: t.secVencimiento || null,
    numero: t.secNumero || null,
    // El subido en el registro solo lo abre soporte
    docUrl: esDocumentoPrivado(t.secDocUrl) ? null : t.secDocUrl || null,
    motivo: t.secMotivoRechazo || null,
    revisadoAt: t.secRevisadoAt || null,
  };
}

module.exports = { TRABAJOS_SEC, RUBROS_SEC, requiereSec, secVigente, estadoSec, fechaVencimientoSec };
