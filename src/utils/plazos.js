// Plazos entre que el técnico se ofrece y el cliente paga.
const PLAZO_PAGO_MIN = 15; // para pagar, desde que el cliente elige técnico

// Hasta cuándo puede pagar (null si no hay un pago inicial pendiente)
function pagarAntesDe(s, pagos = s.pagos) {
  if (s.estado !== 'CONFIRMADO' || !s.elegidoAt || pagos?.some(p => p.escrowAt)) return null;
  return new Date(new Date(s.elegidoAt).getTime() + PLAZO_PAGO_MIN * 60 * 1000);
}

// Pedido inmediato: pasada la hora a la que dijo que podía llegar, la oferta ya no
// se puede elegir. No bloquea nada: el técnico puede volver a postular con otra hora.
function ofertaVencida(postulacion, agendado, ahora = new Date()) {
  return !agendado && !!postulacion.llegadaAt && new Date(postulacion.llegadaAt) <= ahora;
}

module.exports = { PLAZO_PAGO_MIN, pagarAntesDe, ofertaVencida };
