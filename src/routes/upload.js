const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const multer = require('multer');
const prisma = require('../lib/prisma');
const { authenticate } = require('../middlewares/authenticate');
const { AppError } = require('../utils/AppError');

// Fotos en Postgres (tabla `fotos`), servidas en GET /api/fotos/:id.
// La app las comprime antes de subir (1280 px, JPEG ~150–350 KB).
const MIME_PERMITIDOS = ['image/jpeg', 'image/png', 'image/webp'];
const TIPOS = ['problema', 'trabajo', 'cierre', 'boleta', 'materiales', 'disputa', 'disputa_tecnico', 'avatar', 'sec'];
const BASE_URL = (process.env.BACKEND_URL || 'https://fixya-backend-production.up.railway.app').replace(/\/+$/, '');

const upload = multer({
  storage: multer.memoryStorage(),
  // La app manda una foto y el campo "tipo"; el resto de los topes frena peticiones armadas para botar el servidor
  limits: { fileSize: 8 * 1024 * 1024, files: 4, fields: 5, parts: 10, fieldSize: 1000, fieldNameSize: 100, fieldNestingDepth: 1, fieldArrayIndexLimit: 4 },
  fileFilter: (_req, file, cb) => {
    if (!MIME_PERMITIDOS.includes(file.mimetype)) {
      return cb(new AppError('Solo se permiten imágenes JPG, PNG o WEBP', 422));
    }
    cb(null, true);
  },
});

// Confirma por los primeros bytes que el archivo de verdad es una imagen
// (el mimetype lo declara el cliente y se puede falsear).
function esImagenReal(buf) {
  if (!buf || buf.length < 12) return false;
  const jpg = buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF;
  const png = buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47;
  const webp = buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP';
  return jpg || png || webp;
}

async function guardarFoto(file, tipo, user) {
  if (!esImagenReal(file.buffer)) throw new AppError('El archivo no es una imagen válida', 422);
  const id = crypto.randomBytes(24).toString('hex'); // 48 hex, imposible de adivinar
  await prisma.foto.create({
    data: {
      id,
      mime: file.mimetype,
      datos: file.buffer,
      tamano: file.size,
      tipo: TIPOS.includes(tipo) ? tipo : 'misc',
      subidoPorId: user.id,
      subidoPorRol: user.rol,
    },
  });
  return `${BASE_URL}/api/fotos/${id}`;
}

// POST /api/upload/foto — Subir una foto
router.post('/foto', authenticate, upload.single('foto'), async (req, res, next) => {
  try {
    if (!req.file) throw new AppError('No se recibió ninguna foto', 400);
    const { tipo } = req.body; // 'problema' | 'trabajo' | 'cierre' | 'boleta' | 'materiales' | 'disputa' | ...
    const url = await guardarFoto(req.file, tipo, req.user);
    res.json({ url, tipo });
  } catch (err) { next(err); }
});

// POST /api/upload/fotos — Subir múltiples fotos (máx 4)
router.post('/fotos', authenticate, upload.array('fotos', 4), async (req, res, next) => {
  try {
    if (!req.files || req.files.length === 0) throw new AppError('No se recibieron fotos', 400);
    const { tipo } = req.body;
    const urls = [];
    for (const file of req.files) urls.push(await guardarFoto(file, tipo, req.user));
    res.json({ urls });
  } catch (err) { next(err); }
});

module.exports = router;
