// Política de cancelación (aprobada por el usuario el 2026-12-07).
// Función pura: dice qué pasa si "rol" cancela ahora, sin tocar la base.

// Cargo de visita. Cuando cancela el cliente (o no está), al técnico le tocan estos
// $5.000 y el cliente paga además la comisión de FixYa del pedido, para que no
// convenga arreglarse por fuera (2026-12-12). Cuando el técnico se retira porque no
// prosperó su ajuste de tarifa, son solo los $5.000 y quedan para FixYa (2026-12-10).
// El cliente que cancela no paga nada mientras el técnico no salga, también en
// agendados; desde que sale paga al menos la comisión (2026-12-22)
const CARGO_VISITA = 5000;
const GRACIA_CLIENTE_MS = 5 * 60 * 1000;           // desde que sale: solo la comisión
const GRACIA_TECNICO_MS = 10 * 60 * 1000;          // desde que entra el pago
const ANTICIPO_AGENDADO_MS = 12 * 60 * 60 * 1000;  // técnico: sin falla hasta 12 h antes
const PLAZO_TARIFA_MS = 10 * 60 * 1000;            // respuesta del cliente al ajuste
const PLAZO_AUSENTE_MS = 15 * 60 * 1000;           // espera del técnico si no hay nadie

// Un cargo a la tarjeta guardada solo se puede anular completo y el primer día
const PLAZO_ANULAR_MS = 24 * 60 * 60 * 1000;
const anulable = (pago, ahora = new Date()) =>
  !!pago.proveedorData?.conTarjeta && !!pago.escrowAt && ahora - new Date(pago.escrowAt) < PLAZO_ANULAR_MS;

const ESTADOS_CANCELABLES = ['PENDIENTE', 'CON_POSTULANTES', 'CONFIRMADO', 'EN_CAMINO'];

// "No llegó": pasados 30 min de la hora de llegada, cancelar no cuesta
const MARGEN_NO_LLEGO_MS = 30 * 60 * 1000;
const ETA_POR_DEFECTO_MIN = 15;

const postulacionElegida = (s) => s.postulaciones?.find(p => p.tecnicoId === s.tecnicoId);
const viajeMs = (p) => (p?.tiempoEta || ETA_POR_DEFECTO_MIN) * 60 * 1000;
const pagadoAt = (pagos) => pagos?.find(p => p.tipo === 'inicial' && p.escrowAt)?.escrowAt;

// "08:00–12:00" → duración del bloque agendado
function duracionBloqueMs(bloque) {
  const m = String(bloque || '').match(/(\d{1,2}):(\d{2})\D+(\d{1,2}):(\d{2})/);
  return m ? Math.max(0, (m[3] * 60 + +m[4]) - (m[1] * 60 + +m[2])) * 60 * 1000 : 0;
}

// Hora a la que el técnico elegido dijo que llega (pedidos inmediatos). Si el pago
// entró tarde y ya no alcanzaba, se corre: nunca antes del pago más el viaje.
function horaLlegada(s, pagos = s.pagos) {
  const p = s.tecnicoId ? postulacionElegida(s) : null;
  const pagado = pagadoAt(pagos);
  if (s.agendado || !p?.llegadaAt || !pagado) return null;
  return new Date(Math.max(new Date(p.llegadaAt).getTime(), new Date(pagado).getTime() + viajeMs(p)));
}

function noLlegoDesde(s, pagos = s.pagos) {
  // Si avisó que está en la puerta y no hay nadie, ya llegó
  if (!['CONFIRMADO', 'EN_CAMINO'].includes(s.estado) || s.clienteAusenteAt) return null;
  let hora = horaLlegada(s, pagos);
  const pagado = pagadoAt(pagos);
  // Agendado: el final del bloque (o el pago más el viaje, si entró más tarde)
  if (!hora && s.agendado && s.fechaAgendada && pagado) {
    hora = new Date(Math.max(
      new Date(s.fechaAgendada).getTime() + duracionBloqueMs(s.bloqueHorario),
      new Date(pagado).getTime() + viajeMs(postulacionElegida(s))));
  }
  // Sin hora comprometida (postulaciones antiguas): desde que salió
  if (!hora && s.estado === 'EN_CAMINO' && s.tecnicoEnCaminoAt) {
    hora = new Date(new Date(s.tecnicoEnCaminoAt).getTime() + viajeMs(postulacionElegida(s)));
  }
  return hora ? new Date(hora.getTime() + MARGEN_NO_LLEGO_MS) : null;
}

// El técnico avisó que no hay nadie: desde cuándo puede retirarse. La espera se
// cuenta desde la hora comprometida si avisó antes de ella.
function retiroPorAusenciaDesde(s, pagos = s.pagos) {
  if (s.estado !== 'EN_CAMINO' || !s.clienteAusenteAt) return null;
  const comprometida = s.agendado ? s.fechaAgendada : horaLlegada(s, pagos);
  const desde = Math.max(new Date(s.clienteAusenteAt).getTime(), comprometida ? new Date(comprometida).getTime() : 0);
  return new Date(desde + PLAZO_AUSENTE_MS);
}

// Flow no devuelve la plata sola: quien la recibe tiene que aceptarla
const AVISO_ACEPTAR_REEMBOLSO = 'Para recibir la devolución debes aceptarla en el correo que te enviará Flow.';
// Lo cobrado con la tarjeta guardada y anulado a tiempo no pide nada al cliente
const AVISO_DEVUELTO_TARJETA = 'Vuelve a tu tarjeta, sin que tengas que hacer nada.';
// Antes de cancelar no se sabe si Flow aceptará anular el cargo
const AVISO_A_LA_TARJETA = 'La devolución va a tu tarjeta; si Flow te envía un correo, acéptala ahí.';

const pesos = (n) => '$' + Math.round(n).toLocaleString('es-CL');

// Lo que se le retiene al cliente por la visita: los $5.000 del técnico más la
// comisión que venía en su pago
function cargoCliente(pagos) {
  const inicial = (pagos || []).find(p => p.tipo === 'inicial' && p.estado === 'EN_ESCROW');
  return CARGO_VISITA + Math.round(inicial?.comisionMonto || 0);
}

// Con el trabajo iniciado el técnico solo puede retirarse si el ajuste de tarifa
// no prosperó por el cliente: lo rechazó, o no respondió a tiempo.
function retiroPorTarifa(s, ahora) {
  if (s.estado !== 'EN_TRABAJO') return false;
  if (s.modTarifaEstado === 'rechazada') return !!s.modTarifaRechazadaAt;
  return s.modTarifaEstado === 'pendiente' && !!s.modTarifaAt
    && ahora - new Date(s.modTarifaAt) >= PLAZO_TARIFA_MS;
}

function evaluarCancelacion(solicitud, pagos, rol, ahora = new Date()) {
  const no = (status, mensaje) => ({ permitido: false, status, mensaje });
  // 410: ya no hay nada que cancelar (la app limpia la solicitud guardada)
  if (solicitud.estado === 'CANCELADO') return no(410, 'Esta solicitud ya estaba cancelada');
  if (solicitud.estado === 'COMPLETADO') return no(410, 'Este trabajo ya está terminado');

  const porTarifa = rol === 'tecnico' && retiroPorTarifa(solicitud, ahora);
  if (!porTarifa && !ESTADOS_CANCELABLES.includes(solicitud.estado)) {
    if (rol === 'tecnico' && solicitud.estado === 'EN_TRABAJO' && solicitud.modTarifaEstado === 'pendiente') {
      return no(409, 'El cliente tiene 10 minutos para responder el ajuste de tarifa. Espera su respuesta.');
    }
    return no(409, 'No se puede cancelar un trabajo en curso. Si hay un problema, escribe a soporte.');
  }

  const retenidos = pagos.filter(p => p.estado === 'EN_ESCROW');
  const total = retenidos.reduce((suma, p) => suma + p.monto, 0);
  // Milisegundos que faltan para el bloque agendado (negativo: ya empezó)
  const faltaAgenda = solicitud.agendado && solicitud.fechaAgendada
    ? new Date(solicitud.fechaAgendada) - ahora
    : null;

  // Esperó en la puerta el plazo completo y el cliente no apareció
  const desdeAusencia = rol === 'tecnico' ? retiroPorAusenciaDesde(solicitud, pagos) : null;
  const porAusencia = !!desdeAusencia && ahora >= desdeAusencia;

  let cargo = 0;
  let tardia = false;
  let noLlego = false;
  let soloComision = false; // el cliente cancela en los primeros minutos del viaje
  const visita = cargoCliente(pagos);
  if (total > 0) {
    if (porTarifa) {
      cargo = CARGO_VISITA;
    } else if (porAusencia) {
      cargo = visita;
    } else if (rol === 'usuario') {
      // Pasada la hora de llegada, haya salido o no, no se cobra
      const limite = noLlegoDesde(solicitud, pagos);
      noLlego = !!limite && ahora >= limite;
      if (!noLlego && solicitud.estado === 'EN_CAMINO') {
        const salio = solicitud.tecnicoEnCaminoAt;
        // Con el técnico esperando en la puerta ya no hay minutos de gracia
        if (solicitud.clienteAusenteAt || (salio && ahora - new Date(salio) > GRACIA_CLIENTE_MS)) {
          cargo = visita;
        } else {
          cargo = visita - CARGO_VISITA;
          soloComision = true;
        }
      }
    } else if (solicitud.estado === 'EN_CAMINO') {
      tardia = true;
    } else if (faltaAgenda !== null) {
      tardia = faltaAgenda < ANTICIPO_AGENDADO_MS;
    } else {
      const entro = retenidos.find(p => p.tipo === 'inicial')?.escrowAt;
      tardia = !!entro && ahora - new Date(entro) > GRACIA_TECNICO_MS;
    }
  }
  cargo = Math.min(cargo, total);
  const reembolso = total - cargo;
  const cargoParaTecnico = !porTarifa;
  // De lo retenido, al técnico le tocan los $5.000; el resto es de FixYa
  const cargoTecnico = cargoParaTecnico && !soloComision ? Math.min(CARGO_VISITA, cargo) : 0;

  // El mensaje del técnico nunca incluye lo que pagó el cliente
  let mensaje;
  if (porTarifa) {
    mensaje = 'Te retiras porque no se acordó la nueva tarifa. No tiene penalización.'
      + (cargo ? ` El cargo de visita de ${pesos(cargo)} que paga el cliente es para FixYa.` : '');
  } else if (porAusencia) {
    mensaje = 'El cliente no apareció. Te retiras sin penalización'
      + (cargoTecnico ? ` y se te reconoce el cargo de visita de ${pesos(cargoTecnico)}.` : '.');
  } else if (rol === 'usuario') {
    if (total === 0) mensaje = 'No se te cobra nada.';
    else if (noLlego) mensaje = `Tu técnico no ha llegado: no se te cobra nada y se te devuelven los ${pesos(reembolso)} completos.`;
    else if (cargo === 0) mensaje = `Se te devuelven los ${pesos(reembolso)} completos.`;
    else if (soloComision) mensaje = `Tu técnico ya va en camino: se cobran ${pesos(cargo)} de gastos operativos y se te devuelven ${pesos(reembolso)}.`;
    else mensaje = `Se cobra un cargo de visita de ${pesos(cargo)} y se te devuelven ${pesos(reembolso)}.`;
    const conTarjeta = retenidos.every(p => p.proveedorData?.conTarjeta);
    // Con cargo de visita y a tiempo: se anula el cobro completo y el cargo va aparte
    const aparte = cargo > 0 && !!solicitud.usuario?.tarjetaUltimos4 && retenidos.every(p => anulable(p, ahora));
    const avisoTarjeta = aparte
      ? `La devolución va a tu tarjeta: verás anulado el cobro de ${pesos(total)} y un cargo nuevo de ${pesos(cargo)}. Si Flow te envía un correo, acéptala ahí.`
      : AVISO_A_LA_TARJETA;
    if (reembolso > 0) mensaje += ` ${conTarjeta ? avisoTarjeta : AVISO_ACEPTAR_REEMBOLSO}`;
  } else {
    mensaje = (total > 0
      ? 'El cliente recibe la devolución completa y su solicitud vuelve a buscar técnico.'
      : 'La solicitud del cliente vuelve a buscar técnico.')
      + (tardia ? ' Quedará registrada como cancelación tardía.' : ' No tiene penalización.');
    if (desdeAusencia) {
      mensaje += ` Si esperas ${Math.ceil((desdeAusencia - ahora) / 60000)} min más, puedes retirarte sin penalización y con el cargo de visita.`;
    }
  }

  // cargoVisita: lo que se le retiene al cliente; cargoTecnico: lo que recibe el técnico
  return { permitido: true, porTarifa, porAusencia, noLlego, soloComision, total, cargoVisita: cargo, cargoTecnico, reembolso, tardia, mensaje };
}

// ── Registro de cancelaciones, para soporte ──
const KM_EN_LA_PUERTA = 0.3;

// 'tecnico' = "No puedo ir"; 'no_llego' = el cliente canceló porque no llegó;
// 'ausente' = no había nadie; 'ajuste' = sin acuerdo de tarifa; 'cliente' = lo demás.
// Las anteriores a 2026-12-14 no lo guardaron: se deduce.
function tipoCancelacion(c) {
  if (c.tipo) return c.tipo;
  if (c.motivo === 'El técnico no llegó') return 'no_llego';
  if (c.motivo === 'El cliente no estaba en el domicilio') return 'ausente';
  if (c.canceladoPor === 'usuario') return 'cliente';
  return c.cargoVisita > 0 ? 'ajuste' : 'tecnico';
}

// Señal de que pudieron arreglarse por fuera: el técnico estaba en la puerta y el
// trabajo se cayó sin que nadie pagara nada
function posibleArreglo(c) {
  if (c.distanciaM == null || c.distanciaM > KM_EN_LA_PUERTA * 1000) return false;
  const tipo = tipoCancelacion(c);
  return tipo === 'tecnico' || tipo === 'no_llego' || (tipo === 'cliente' && !c.cargoVisita);
}

// Técnicos con fallas en las filas recibidas; "seguido" = dos o más
function resumenPorTecnico(filas) {
  const por = new Map();
  for (const c of filas) {
    const tipo = tipoCancelacion(c);
    const enPuerta = posibleArreglo(c);
    if (!c.tecnicoId || (tipo !== 'tecnico' && tipo !== 'no_llego' && !enPuerta)) continue;
    const r = por.get(c.tecnicoId) || { tecnicoId: c.tecnicoId, noPudoIr: 0, noLlego: 0, enPuerta: 0, tardias: 0 };
    if (tipo === 'tecnico') r.noPudoIr++;
    if (tipo === 'no_llego') r.noLlego++;
    if (enPuerta) r.enPuerta++;
    if (c.tardia) r.tardias++;
    por.set(c.tecnicoId, r);
  }
  const fallas = (r) => r.noPudoIr + r.noLlego;
  return [...por.values()]
    .map(r => ({ ...r, seguido: fallas(r) >= 2 }))
    .sort((a, b) => b.enPuerta - a.enPuerta || fallas(b) - fallas(a));
}

module.exports = {
  evaluarCancelacion, horaLlegada, noLlegoDesde, retiroPorAusenciaDesde, cargoCliente, anulable, CARGO_VISITA, GRACIA_CLIENTE_MS,
  GRACIA_TECNICO_MS, ANTICIPO_AGENDADO_MS, PLAZO_TARIFA_MS, PLAZO_AUSENTE_MS, AVISO_ACEPTAR_REEMBOLSO, AVISO_DEVUELTO_TARJETA,
  KM_EN_LA_PUERTA, tipoCancelacion, posibleArreglo, resumenPorTecnico,
};
