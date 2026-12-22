// Cómo se normaliza el correo al registrarse, ingresar o recuperar la contraseña: solo se pasa
// a minúsculas. Por defecto express-validator además borra puntos y "subdirecciones", y en
// Yahoo corta en el guion: "maria-jose@yahoo.com" quedaba "maria@yahoo.com", otro buzón.
const OPCIONES_EMAIL = {
  gmail_remove_dots: false,
  gmail_remove_subaddress: false,
  outlookdotcom_remove_subaddress: false,
  yahoo_remove_subaddress: false,
  icloud_remove_subaddress: false,
};

module.exports = { OPCIONES_EMAIL };
