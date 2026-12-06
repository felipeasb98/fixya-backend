// Certificación SEC de los técnicos: trabajos que la exigen y si está vigente.

// Trabajos que solo pueden tomar técnicos con certificación SEC vigente
const TRABAJOS_SEC = [
  'Corte parcial de luz en zona específica',
  'Problema con automático (breaker)',
  'Diagnóstico eléctrico (sin obras)',
  'Instalación calefont', 'Instalación de termostato',
  'Cambio de caldera', 'Instalación de cañería',
];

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
    docUrl: t.secDocUrl || null,
    motivo: t.secMotivoRechazo || null,
    revisadoAt: t.secRevisadoAt || null,
  };
}

module.exports = { TRABAJOS_SEC, secVigente, estadoSec };
