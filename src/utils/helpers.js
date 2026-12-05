// ── Generar código único tipo "FY-1711234567-429" ─────────────
// Usa timestamp + random para garantizar unicidad entre deploys
function generarCodigo() {
  const ts = Date.now().toString(36).toUpperCase();
  const rnd = Math.floor(Math.random() * 9999).toString().padStart(4, '0');
  return `FY-${ts}-${rnd}`;
}

// ── Formatear precio chileno ───────────────────────────────────
function formatPrecio(n) {
  return '$' + Math.round(n).toLocaleString('es-CL');
}

// ── Calcular comisión ──────────────────────────────────────────
function calcularComision(monto, pct) {
  return Math.round((monto * pct) / 100);
}

// ── Desglosar lo que paga el cliente ───────────────────────────
// Regla de FixYa: el valor del trabajo es lo que cobra el técnico, y el
// cliente paga ese valor × (1 + pct/100). La comisión es ese recargo.
// Ej. valor $20.000, pct 10 → cliente $22.000, técnico $20.000, FixYa $2.000.
// (Misma fórmula que montoNetoTecnico() en app.html.)
function desglosarPagoCliente(montoCliente, pct) {
  const alTecnico = Math.round(montoCliente / (1 + pct / 100));
  return { alTecnico, comision: montoCliente - alTecnico };
}

// ── Limpiar lista de fotos ─────────────────────────────────────
// Solo URLs http(s) cortas (las de /api/fotos/:id), máximo `max`: evita
// guardar base64 de varios MB o texto arbitrario en la solicitud.
function limpiarUrlsFotos(lista, max = 4) {
  if (!Array.isArray(lista)) return [];
  return lista
    .filter(u => typeof u === 'string' && u.length <= 500 && /^https?:\/\//i.test(u))
    .slice(0, max);
}

module.exports = { generarCodigo, formatPrecio, calcularComision, desglosarPagoCliente, limpiarUrlsFotos };
