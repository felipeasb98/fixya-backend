const crypto = require('crypto');
const { AppError } = require('../utils/AppError');

const FLOW_API_URL = process.env.FLOW_ENV === 'production'
  ? 'https://www.flow.cl/api'
  : 'https://sandbox.flow.cl/api';

// Leer variables dentro de cada función para evitar que queden undefined
// si el módulo se carga antes de que Railway inyecte las variables
function getKeys() {
  const apiKey    = process.env.FLOW_API_KEY;
  const secretKey = process.env.FLOW_SECRET_KEY;
  if (!apiKey)    throw new Error('FLOW_API_KEY no configurada');
  if (!secretKey) throw new Error('FLOW_SECRET_KEY no configurada');
  return { apiKey, secretKey };
}

// ── Firmar parámetros con HMAC-SHA256 (requerido por Flow) ────
function firmar(params, secretKey) {
  const keys = Object.keys(params).sort();
  const cadena = keys.map(k => `${k}${params[k]}`).join('');
  return crypto.createHmac('sha256', secretKey).update(cadena).digest('hex');
}

// Si Flow está caído responde una página en vez de JSON (o no responde): se avisa en
// palabras claras, y una respuesta así nunca se toma como buena
async function pedirFlow(url, opciones) {
  let res;
  try {
    res = await fetch(url, opciones);
    return { res, data: JSON.parse(await res.text()) };
  } catch (e) {
    console.error('[flow] sin respuesta válida', res?.status || '', e.message);
    throw new AppError('Flow no está disponible en este momento, intenta en unos minutos.', 503);
  }
}

// ── Crear pago en Flow ────────────────────────────────────────
// timeout: segundos tras los cuales Flow ya no deja pagar la orden (opcional)
async function crearPago({ commerceOrder, amount, subject, email, urlConfirmacion, urlRetorno, timeout }) {
  const { apiKey, secretKey } = getKeys();

  const params = {
    apiKey,
    commerceOrder:   String(commerceOrder),
    subject:         subject.substring(0, 255),
    amount:          Math.round(amount),
    email:           email || '',
    urlConfirmation: urlConfirmacion,
    urlReturn:       urlRetorno,
    currency:        'CLP',
    paymentMethod:   9,
    ...(timeout && { timeout: Math.round(timeout) }),
  };

  params.s = firmar(params, secretKey);

  const body = new URLSearchParams(params);
  const { data } = await pedirFlow(`${FLOW_API_URL}/payment/create`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });

  if (data.code && data.code !== 0) {
    throw new AppError(data.message || 'Error al crear pago en Flow', 502);
  }

  return {
    token:   data.token,
    urlPago: `${data.url}?token=${data.token}`,
  };
}

// ── Confirmar pago (webhook de Flow) ─────────────────────────
async function confirmarPago(token) {
  const { apiKey, secretKey } = getKeys();

  const params = { apiKey, token };
  params.s = firmar(params, secretKey);

  const url = `${FLOW_API_URL}/payment/getStatus?${new URLSearchParams(params)}`;
  const { data } = await pedirFlow(url);

  return {
    ok:            data.status === 2,
    status:        data.status,
    commerceOrder: data.commerceOrder,
    flowOrder:     data.flowOrder,
    amount:        data.amount,
    fecha:         data.paymentData?.date,
    medio:         data.paymentData?.mediaType,
  };
}

// ── Reembolso ─────────────────────────────────────────────────
// Nota: refund/create es asíncrono — un code:0 aquí solo confirma que
// Flow creó la orden de reembolso, no que el dinero ya se devolvió: quien
// la recibe debe aceptarla. El pago se marca REEMBOLSADO (ya no es del
// técnico) y el avance de la devolución se sigue en reembolsosService.js.
//
// La transacción original se identifica con el número de orden de Flow (el de
// la orden pagada, tokenPago = pago.proveedorId): cada reintento de pago crea
// otra orden con el mismo commerceOrder y Flow rechaza reembolsar por él.
async function reembolsar({ commerceTrxId, tokenPago, flowOrder, amount, receiverEmail, urlCallBack }) {
  const { apiKey, secretKey } = getKeys();

  // Un cargo a tarjeta guardada no tiene token: llega con su número de orden
  const orden = flowOrder ? { ok: true, flowOrder }
    : tokenPago ? await confirmarPago(tokenPago) : null;

  const params = {
    apiKey,
    refundCommerceOrder: `refund-${commerceTrxId}-${Date.now()}`,
    receiverEmail,
    amount: Math.round(amount),
    urlCallBack,
    ...(orden?.ok && orden.flowOrder ? { flowTrxId: orden.flowOrder } : { commerceTrxId }),
  };
  params.s = firmar(params, secretKey);

  const body = new URLSearchParams(params);
  const { res, data } = await pedirFlow(`${FLOW_API_URL}/refund/create`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });

  return { ok: res.ok && !data.code, data };
}

// ── Estado de un reembolso (el token lo entrega refund/create) ──
async function consultarReembolso(token) {
  const { apiKey, secretKey } = getKeys();

  const params = { apiKey, token };
  params.s = firmar(params, secretKey);

  const { res, data } = await pedirFlow(`${FLOW_API_URL}/refund/getStatus?${new URLSearchParams(params)}`);
  return { ok: res.ok && !data.code, data };
}

// ── Tarjeta guardada (Cargo Automático de Flow) ──────────────
// Flow guarda la tarjeta; aquí solo queda el id del cliente en Flow, la
// marca y los últimos 4 dígitos.
async function llamarFlow(metodo, ruta, datos) {
  const { apiKey, secretKey } = getKeys();
  const params = { apiKey, ...datos };
  params.s = firmar(params, secretKey);

  const query = new URLSearchParams(params).toString();
  const { res, data } = await pedirFlow(
    metodo === 'GET' ? `${FLOW_API_URL}${ruta}?${query}` : `${FLOW_API_URL}${ruta}`,
    metodo === 'GET' ? undefined : {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: query,
    }
  );
  return { ok: res.ok && !data.code, data };
}

const crearClienteFlow = ({ nombre, email, externalId }) =>
  llamarFlow('POST', '/customer/create', { name: nombre, email, externalId });

// Devuelve la página de Flow donde el cliente escribe su tarjeta
const registrarTarjeta = ({ customerId, urlRetorno }) =>
  llamarFlow('POST', '/customer/register', { customerId, url_return: urlRetorno });

const estadoRegistroTarjeta = (token) =>
  llamarFlow('GET', '/customer/getRegisterStatus', { token });

const eliminarTarjeta = (customerId) =>
  llamarFlow('POST', '/customer/unRegister', { customerId });

// status 2 = pagado, igual que en payment/getStatus
const cobrarTarjeta = ({ customerId, amount, subject, commerceOrder }) =>
  llamarFlow('POST', '/customer/charge', {
    customerId, amount: Math.round(amount), subject: subject.substring(0, 255), commerceOrder,
  });

const consultarPorOrden = (commerceOrder) =>
  llamarFlow('GET', '/payment/getStatusByCommerceId', { commerceId: commerceOrder });

// Anula completo un cargo a tarjeta; Flow solo lo permite el primer día
const anularCargo = (flowOrder) =>
  llamarFlow('POST', '/customer/reverseCharge', { flowOrder });

module.exports = {
  crearPago, confirmarPago, reembolsar, consultarReembolso,
  crearClienteFlow, registrarTarjeta, estadoRegistroTarjeta, eliminarTarjeta,
  cobrarTarjeta, consultarPorOrden, anularCargo,
};
