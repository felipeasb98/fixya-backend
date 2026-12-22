// El servidor corre en UTC: los días y las semanas se cuentan con la hora de Chile.

// Fecha de hoy en Chile (YYYY-MM-DD)
function hoyEnChile(ahora = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Santiago', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(ahora);
}

// Instante en que empezó ese día en Chile (UTC-3 o UTC-4 según la época del año)
function inicioDiaEnChile(fecha) {
  for (const hora of ['03', '04']) {
    const d = new Date(`${fecha}T${hora}:00:00Z`);
    if (hoyEnChile(d) === fecha && hoyEnChile(new Date(d.getTime() - 1)) !== fecha) return d;
  }
  return new Date(`${fecha}T03:00:00Z`);
}

// Inicio de hoy y del lunes de esta semana, en hora de Chile
function inicioHoyYSemana(ahora = new Date()) {
  const hoy = hoyEnChile(ahora);
  const lunes = new Date(`${hoy}T12:00:00Z`);
  lunes.setUTCDate(lunes.getUTCDate() - ((lunes.getUTCDay() + 6) % 7));
  return { hoy: inicioDiaEnChile(hoy), semana: inicioDiaEnChile(lunes.toISOString().slice(0, 10)) };
}

module.exports = { hoyEnChile, inicioDiaEnChile, inicioHoyYSemana };
