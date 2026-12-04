// Antes de que el cliente pague, el técnico no debe poder ubicar el domicilio
// exacto ni contactar al cliente por fuera de FixYa. Se le muestra la calle con
// el número en un rango de 100 (147 → 100-199), sin depto/referencia, y
// coordenadas aproximadas a ~200 m.

function rangoNumero(n) {
  const base = Math.floor(n / 100) * 100;
  return `${base}-${base + 99}`;
}

// "Manuel de Salas 147, Ñuñoa, Depto 4B" → "Manuel de Salas 100-199, Ñuñoa"
// Solo se toma como número de casa el que va al FINAL de la calle, así
// "Calle 10 de Julio 455" → "Calle 10 de Julio 400-499" y "Calle 10 de Julio"
// queda igual. El depto/referencia se agrega después de una coma y se descarta.
function direccionAproximada(direccion, comuna) {
  if (!direccion) return comuna || null;
  const partes = direccion.split(',').map(p => p.trim()).filter(Boolean);
  const calle = partes[0] || '';

  const m = calle.match(/^(.*?)\s*#?\s*(\d+)\s*[A-Za-z]?$/);
  const calleAprox = m ? `${m[1] ? m[1] + ' ' : ''}${rangoNumero(parseInt(m[2], 10))}` : calle;

  // La comuna viene en la segunda parte del texto de Google, a veces precedida
  // del código postal ("7750000 Ñuñoa"), que se quita. Si aún tiene dígitos es
  // más probablemente un depto/piso, y no se muestra.
  const parte2 = (partes[1] || '').replace(/^\d{7}\s+/, '');
  const comunaTxt = comuna || (parte2 && !/\d/.test(parte2) ? parte2 : '');
  return comunaTxt ? `${calleAprox}, ${comunaTxt}` : calleAprox;
}

function coordAproximada(x) {
  return x == null ? null : Math.round(x * 500) / 500;
}

// Copia de la solicitud apta para un técnico que todavía no tiene el trabajo
// pagado: dirección por rango, coordenadas aproximadas y sin teléfono del cliente.
function ocultarDatosCliente(solicitud) {
  const copia = {
    ...solicitud,
    direccion: direccionAproximada(solicitud.direccion, solicitud.comuna),
    latitud: coordAproximada(solicitud.latitud),
    longitud: coordAproximada(solicitud.longitud),
    direccionAproximada: true,
  };
  if (copia.usuario) {
    const { telefono, ...usuario } = copia.usuario;
    copia.usuario = usuario;
  }
  return copia;
}

module.exports = { direccionAproximada, coordAproximada, ocultarDatosCliente };
