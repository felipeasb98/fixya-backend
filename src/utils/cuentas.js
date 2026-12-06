// Opciones válidas de cuenta bancaria. Son las mismas que ofrece el formulario
// de registro de técnico en app.html (rt-banco / rt-tipo-cuenta).
const BANCOS = [
  'Banco de Chile', 'Banco Santander', 'Banco BCI', 'Banco Estado', 'Banco Scotiabank',
  'Banco Itaú', 'Banco Falabella', 'Banco Ripley', 'Mercado Pago', 'Otro',
];
const TIPOS_CUENTA = ['Cuenta corriente', 'Cuenta vista', 'Cuenta RUT', 'Cuenta de ahorro'];

// Deja solo los dígitos ("00-123 456" → "00123456"). Valida 6 a 20 dígitos.
const soloDigitos = (v) => String(v == null ? '' : v).replace(/\D/g, '');
const numeroCuentaValido = (v) => /^\d{6,20}$/.test(soloDigitos(v));

module.exports = { BANCOS, TIPOS_CUENTA, soloDigitos, numeroCuentaValido };
