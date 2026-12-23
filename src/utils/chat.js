// El chat se abre con el pago en escrow y desde que el técnico va en camino
const AVISO_CHAT_CERRADO = 'El chat se habilita cuando el técnico va en camino.';

function chatAbierto(s) {
  return ['EN_CAMINO', 'EN_TRABAJO'].includes(s.estado) && (s.pagos || []).some(p => p.escrowAt);
}

module.exports = { chatAbierto, AVISO_CHAT_CERRADO };
