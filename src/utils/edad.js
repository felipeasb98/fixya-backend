// Solo se registran mayores de edad (clientes y técnicos).
const { AppError } = require('./AppError');

const EDAD_MINIMA = 18;

// Fecha de hoy en Chile (YYYY-MM-DD). El servidor corre en UTC: con su fecha,
// quien cumple 18 mañana pasaría desde esta noche.
function hoyEnChile(ahora) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Santiago', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(ahora);
}

// La fecha de nacimiento del registro (YYYY-MM-DD, como la entrega el campo de fecha).
// Devuelve el Date a guardar; lanza si falta, no es una fecha real o es menor de edad.
function fechaDeMayorDeEdad(valor, ahora = new Date()) {
  const texto = typeof valor === 'string' ? valor.trim() : '';
  if (!texto) throw new AppError('Indica tu fecha de nacimiento', 422);

  const fecha = new Date(`${texto}T00:00:00Z`);
  const real = /^\d{4}-\d{2}-\d{2}$/.test(texto) && !Number.isNaN(fecha.getTime())
    && fecha.toISOString().slice(0, 10) === texto;
  if (!real || texto < '1900-01-01') throw new AppError('La fecha de nacimiento no es válida', 422);

  const hoy = hoyEnChile(ahora);
  const limite = `${Number(hoy.slice(0, 4)) - EDAD_MINIMA}${hoy.slice(4)}`;
  if (texto > limite) throw new AppError('Debes ser mayor de edad para registrarte', 422);
  return fecha;
}

module.exports = { fechaDeMayorDeEdad, EDAD_MINIMA };
