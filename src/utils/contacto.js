// Teléfonos y direcciones en textos que una parte le escribe a la otra: con esos
// datos podrían arreglarse por fuera de FixYa. Frena las formas comunes; alguien
// decidido puede disimularlos (soporte puede leer el chat).

const DIGITOS = { cero: '0', uno: '1', dos: '2', tres: '3', cuatro: '4', cinco: '5', seis: '6', siete: '7', ocho: '8', nueve: '9' };

// 8 o más dígitos seguidos, aunque vayan separados o escritos en palabras
function contieneTelefono(texto) {
  const limpio = String(texto)
    .replace(/\$\s?(?:\d{1,3}(?:\.\d{3}){1,2}|\d{1,7})(?!\d)/g, ' ')                    // montos
    .replace(/\b(?:0?[1-9]|[12]\d|3[01])[/.-](?:0?[1-9]|1[0-2])[/.-]20\d{2}\b/g, ' ')  // fechas
    .replace(/\b(?:cero|uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve)\b/gi, p => DIGITOS[p.toLowerCase()]);
  return /\d(?:[\s().\-_/*·+]*\d){7,}/.test(limpio);
}

// Lo que sigue al número indica que no es una dirección ("15 minutos", "200 cm")
const UNIDADES = '(?!\\s*(?:min|hora|hrs|h\\b|seg|d[ií]a|metro|mts|cm|mm|km|m\\b|x\\b|%|pesos|lucas|mil\\b|unidad|am\\b|pm\\b|[:.]\\d))';

// "Av. Providencia 1234", "calle Los Aromos 45". "en", "hace"… cortan: "llego a tu calle en 10"
const CON_VIA = new RegExp(
  '(?<![\\p{L}])(?:calle|avenida|avda|av|pasaje|psje|pje|villa|poblaci[oó]n|pobl)(?![\\p{L}])\\.?\\s+' +
  '(?:(?!(?:en|hace|son|hasta|como|y)(?![\\p{L}]))[\\p{L}\\d.\'°º-]+\\s+){0,5}?' +
  '(?:#\\s*|n[°º]\\s*)?\\d{2,5}(?!\\d)' + UNIDADES, 'iu');

// "Manuel de Salas 147": dos o más palabras con mayúscula y un número de 3 a 5 cifras
const NOMBRE_Y_NUMERO = new RegExp(
  '\\p{Lu}\\p{Ll}+(?:\\s+(?:(?:de|del|la|las|los)\\s+){0,2}\\p{Lu}\\p{Ll}+)+\\s+\\d{3,5}(?!\\d)' + UNIDADES, 'u');

// "Los Leones #1234"
const CON_GATO = /\p{L}{3,}\s*#\s*\d{2,5}(?!\d)/u;

function contieneDireccion(texto) {
  const t = String(texto);
  return CON_VIA.test(t) || NOMBRE_Y_NUMERO.test(t) || CON_GATO.test(t);
}

const AVISO_CONTACTO = 'Por tu seguridad no se pueden compartir teléfonos ni direcciones. Edita el texto y vuelve a intentarlo.';

function contieneContacto(texto) {
  return !!texto && (contieneTelefono(texto) || contieneDireccion(texto));
}

module.exports = { contieneContacto, contieneTelefono, contieneDireccion, AVISO_CONTACTO };
