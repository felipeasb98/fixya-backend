const express = require('express');
const router = express.Router();
const prisma = require('../lib/prisma');
const { TIPOS_PRIVADOS } = require('../utils/documentos');

// GET /api/fotos/:id — sirve una foto guardada en Postgres.
// Es pública a propósito: un <img src> no puede mandar el token de sesión.
// El id es aleatorio de 48 caracteres hex (imposible de adivinar) y solo se
// entrega a quien participa del trabajo y a soporte.
router.get('/:id', async (req, res, next) => {
  try {
    if (!/^[a-f0-9]{48}$/.test(req.params.id)) return res.status(404).end();

    const foto = await prisma.foto.findUnique({
      where: { id: req.params.id },
      select: { mime: true, datos: true, tipo: true },
    });
    // La cédula y el certificado del registro solo salen por la ruta de soporte
    if (!foto || TIPOS_PRIVADOS.includes(foto.tipo)) return res.status(404).end();

    res.set({
      'Content-Type': foto.mime,
      // La foto nunca cambia: se puede cachear indefinidamente en el teléfono
      'Cache-Control': 'private, max-age=31536000, immutable',
      // helmet() pone same-origin por defecto, y la app (GitHub Pages) está en
      // otro dominio: sin esto el navegador no muestra la imagen.
      'Cross-Origin-Resource-Policy': 'cross-origin',
      'X-Content-Type-Options': 'nosniff',
      'Content-Disposition': 'inline',
    });
    res.send(Buffer.from(foto.datos));
  } catch (err) { next(err); }
});

module.exports = router;
