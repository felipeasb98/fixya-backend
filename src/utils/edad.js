// Solo se registran mayores de edad (clientes y técnicos).
const { AppError } = require('./AppError');
// Con la fecha UTC del servidor, quien cumple 18 mañana pasaría desde esta noche
const { hoyEnChile } = require('./fechaChile');

const EDAD_MINIMA = 18;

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
