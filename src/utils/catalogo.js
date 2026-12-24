// Catálogo de trabajos y precios de FixYa en el servidor.
//
// Hasta ahora el servidor aceptaba del cliente el trabajo, el rubro y los precios que
// mandaba la app (POST /solicitudes): se podía crear un pedido de cualquier monto o con el
// rubro cambiado (por ejemplo, un trabajo eléctrico como "handyman" para esquivar el SEC).
// Ahora el servidor conoce los trabajos y recalcula el precio con la misma fórmula de la app.
//
// ⚠️ Es una COPIA de los catálogos de `web/app.html` (llamadas `selTrabajo(...)`) y de la
// calculadora de pintura. Si cambias un precio o agregas un trabajo allá, cámbialo también
// aquí: si no, el servidor rechaza el pedido con "El precio de este trabajo cambió".
const { AppError } = require('./AppError');

// Modalidades que ofrece cada trabajo en la app (selTrabajo, último argumento):
//   full   → lo antes posible, agendar y emergencia (×1.5)
//   asap   → lo antes posible y agendar
//   agenda → solo agendar
// [rubro, trabajo, mano de obra, materiales, modalidades]
const TRABAJOS = [
  ['gasfiteria', 'Fuga de agua visible', 39500, 6500, 'full'],
  ['gasfiteria', 'Destape de WC', 42000, 3000, 'full'],
  ['gasfiteria', 'Destape de lavamanos', 32000, 2000, 'full'],
  ['gasfiteria', 'Destape de ducha', 32000, 2000, 'full'],
  ['gasfiteria', 'Fuga en flexibles o conexiones', 21000, 4500, 'full'],
  ['gasfiteria', 'Reparación de llave con goteras', 25000, 5000, 'asap'],
  ['gasfiteria', 'Problema con descarga de WC', 25000, 6000, 'asap'],
  ['gasfiteria', 'Cambio de flotador de WC', 20000, 8000, 'asap'],
  ['gasfiteria', 'Cambio de sifón', 21000, 4500, 'asap'],
  ['gasfiteria', 'Cambio de grifería existente', 34000, 8000, 'asap'],
  ['gasfiteria', 'Sellado de filtraciones en uniones visibles', 25000, 4000, 'asap'],

  ['electricidad', 'Enchufe que no funciona', 24000, 4000, 'asap'],
  ['electricidad', 'Interruptor malo', 21000, 3500, 'asap'],
  ['electricidad', 'Cambio de luminaria', 25000, 5000, 'asap'],
  ['electricidad', 'Instalación de lámpara', 25000, 4000, 'asap'],
  ['electricidad', 'Instalación de timbre o citófono simple', 34000, 5500, 'asap'],
  ['electricidad', 'Corte parcial de luz en zona específica', 42000, 4000, 'full'],
  ['electricidad', 'Problema con automático (breaker)', 34000, 6000, 'full'],
  ['electricidad', 'Diagnóstico eléctrico (sin obras)', 39500, 0, 'asap'],

  ['cerrajeria', 'Apertura de emergencia (sin daño)', 47000, 0, 'full'],
  ['cerrajeria', 'Cambio de bombín / cilindro', 29000, 14000, 'full'],
  ['cerrajeria', 'Cambio o instalación de cerradura', 37000, 20000, 'full'],
  ['cerrajeria', 'Reparación de cerradura', 29000, 4000, 'full'],
  ['cerrajeria', 'Ajuste de puerta que no cierra bien', 21000, 1500, 'full'],

  ['handyman', 'Instalación de TV en muro', 29000, 4000, 'agenda'],
  ['handyman', 'Instalación de repisas', 21000, 3500, 'agenda'],
  ['handyman', 'Armado e instalación de muebles flat pack', 29000, 0, 'agenda'],
  ['handyman', 'Cambio de siliconas (baño o cocina)', 21000, 3000, 'agenda'],
  ['handyman', 'Sellado de filtraciones menores', 25000, 5500, 'agenda'],
  ['handyman', 'Ajuste de puertas / cepillado', 21000, 1000, 'agenda'],
  ['handyman', 'Reparación de bisagras', 20000, 2500, 'agenda'],
  ['handyman', 'Instalación de cortineros o barras de ducha', 20000, 3000, 'agenda'],
];

const CATALOGO = TRABAJOS.map(([rubro, nombre, mo, mat, modo]) => ({ rubro, nombre, mo, mat, modo }));
const POR_NOMBRE = new Map(CATALOGO.map(t => [t.nombre.normalize('NFC'), t]));

// "Cambio de sifón" pregunta si el cliente tiene su propio sifón: el material cambia
const MAT_SIFON_BASE = 4500;   // el cliente tiene el suyo
const MAT_SIFON_TEC = 10000;   // lo trae el técnico
const MATERIALES_ALTERNATIVOS = { 'Cambio de sifón': [MAT_SIFON_BASE, MAT_SIFON_TEC] };

// Pintura de muros: se cobra por m² (la app manda el nombre con los m² a un decimal)
const MO_M2 = 3500;
const MO_MIN_PINTURA = 25000;
const MAX_M2_PINTURA = 20;
const PINTURA = /^Pintura de muros \((\d{1,2}(?:\.\d)?) m²\)$/;

const MO_MIN = 20000;            // la app nunca cotiza menos mano de obra que esto
const COMISION_CLIENTE = 0.10;   // el cliente paga el valor del trabajo × 1.10 (ver helpers.desglosarPagoCliente)
const EMERGENCIA = 1.5;

const entero = (v) => Math.round(Number(v));

// Misma fórmula que updCot() / irATecnicos() en app.html
function calcular(moCatalogo, mat, mult) {
  const moBase = Math.round(Math.max(moCatalogo, MO_MIN) * mult);
  const comision = Math.round((moBase + mat) * COMISION_CLIENTE);
  return { moBase, matEstimado: mat, totalEstimado: moBase + mat + comision };
}

function buscarTrabajo(nombre) {
  return POR_NOMBRE.get(String(nombre || '').normalize('NFC').trim()) || null;
}

const CAMBIO_PRECIO = 'El precio de este trabajo cambió. Recarga la app e inténtalo de nuevo.';

// Revisa lo que mandó la app contra el catálogo y devuelve lo que se debe guardar:
// { rubro (nombre), trabajo, urgencia, moBase, matEstimado, totalEstimado }.
// El rubro sale del catálogo, nunca de lo que diga el cliente.
function validarPedido({ trabajo, urgencia, agendado, moBase, matEstimado, totalEstimado }) {
  if (urgencia != null && urgencia !== '' && urgencia !== 'normal' && urgencia !== 'emergencia') {
    throw new AppError('La urgencia del pedido no es válida', 422);
  }
  const emergencia = urgencia === 'emergencia';
  const nombre = String(trabajo || '').normalize('NFC').trim();
  const pedido = { moBase: entero(moBase), matEstimado: entero(matEstimado || 0), totalEstimado: entero(totalEstimado) };
  const fuera = (cond, msg, status = 422) => { if (cond) throw new AppError(msg, status); };

  // 1. Qué trabajo es, en qué rubro está y qué modalidades tiene
  const t = buscarTrabajo(nombre);
  const p = t ? null : PINTURA.exec(nombre);
  fuera(!t && !p, 'Ese trabajo no está en el catálogo de FixYa. Recarga la app e inténtalo de nuevo.');
  const m2 = p ? parseFloat(p[1]) : 0;
  fuera(p && m2 > MAX_M2_PINTURA, `La pintura admite hasta ${MAX_M2_PINTURA} m² por solicitud`);
  const rubro = t ? t.rubro : 'pintura';
  const modo = t ? t.modo : 'asap';

  // 2. Modalidad pedida
  fuera(emergencia && modo !== 'full', 'Este trabajo no tiene modalidad de emergencia');
  fuera(modo === 'agenda' && agendado !== true, 'Este trabajo solo se puede agendar');

  // 3. Precio
  let candidatos;
  if (t) {
    const mult = emergencia ? EMERGENCIA : 1;
    candidatos = (MATERIALES_ALTERNATIVOS[t.nombre] || [t.mat]).map(mat => calcular(t.mo, mat, mult));
  } else {
    // La app redondea los m² a un decimal en el nombre pero cobra con dos: se acepta
    // cualquier medida que dé ese redondeo
    const mo = (m) => calcular(Math.max(m * MO_M2, MO_MIN_PINTURA), 0, 1).moBase;
    fuera(pedido.moBase < mo(Math.max(m2 - 0.05, 0)) - 1 || pedido.moBase > mo(m2 + 0.05) + 1, CAMBIO_PRECIO, 409);
    candidatos = [{ moBase: pedido.moBase, matEstimado: 0, totalEstimado: pedido.moBase + Math.round(pedido.moBase * COMISION_CLIENTE) }];
  }

  const ok = candidatos.find(c => c.moBase === pedido.moBase && c.matEstimado === pedido.matEstimado && c.totalEstimado === pedido.totalEstimado);
  fuera(!ok, CAMBIO_PRECIO, 409);

  return { rubro, trabajo: t ? t.nombre : nombre, urgencia: emergencia ? 'emergencia' : 'normal', ...ok };
}

module.exports = { CATALOGO, MO_MIN, MO_M2, MO_MIN_PINTURA, MAX_M2_PINTURA, calcular, buscarTrabajo, validarPedido };
