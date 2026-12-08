const express = require('express');
const jwt = require('jsonwebtoken');
const { ObjectId } = require('mongodb');
const { getDb, guardarHistorialGPS } = require('./mongo');

const router = express.Router();
const JWT_SECRET = process.env.JWT_SECRET;

// Middleware JWT (valida sesión sin depender de TiDB ni Mongo)
function verificarToken(req, res, next) {
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : null;
  if (!token) {
    return res.status(401).json({ ok: false, codigo: 'TOKEN_FALTANTE', mensaje: 'Debes iniciar sesión.' });
  }
  try {
    req.usuario = jwt.verify(token, JWT_SECRET);
    next();
  } catch (err) {
    return res.status(401).json({ ok: false, codigo: 'TOKEN_INVALIDO', mensaje: 'Sesión expirada o inválida.' });
  }
}

// Helper centralizado para errores de MongoDB (Mensaje 2)
function manejarErrorMongo(res, err, contexto) {
  console.error(`[MongoDB ERROR - ${contexto}]`, err.message);
  return res.status(503).json({
    ok: false,
    codigo: 'MONGO_NO_DISPONIBLE',
    mensaje: 'Algunas secciones no están disponibles por ahora. Intenta de nuevo en unos minutos.',
    detalle: err.message
  });
}

// ==========================================
// 1. PUBLICACIONES (Comunidad / Feed)
// ==========================================

// Obtener todo el feed (más recientes primero)
router.get('/publicaciones', async (req, res) => {
  try {
    const db = await getDb();
    const posts = await db
      .collection('publicaciones_sociales')
      .find({})
      .sort({ fecha_creacion: -1 })
      .limit(50)
      .toArray();
    res.json({ ok: true, total: posts.length, data: posts });
  } catch (err) {
    return manejarErrorMongo(res, err, 'GET /publicaciones');
  }
});

// Obtener solo las publicaciones del usuario autenticado
router.get('/publicaciones/mias', verificarToken, async (req, res) => {
  try {
    const db = await getDb();
    const posts = await db
      .collection('publicaciones_sociales')
      .find({ id_usuario: req.usuario.id })
      .sort({ fecha_creacion: -1 })
      .toArray();
    res.json({ ok: true, total: posts.length, data: posts });
  } catch (err) {
    return manejarErrorMongo(res, err, 'GET /publicaciones/mias');
  }
});

// Crear publicación
router.post('/publicaciones', verificarToken, async (req, res) => {
  const { descripcion = '', urls_multimedia = [], etiquetas = [], foto_usuario = null } = req.body || {};
  if (!descripcion.trim() && urls_multimedia.length === 0) {
    return res.status(400).json({ ok: false, mensaje: 'Agrega texto o al menos una imagen.' });
  }

  try {
    const db = await getDb();
    const doc = {
      id_usuario: req.usuario.id,
      nombre_usuario: req.usuario.nombre,
      foto_usuario,
      descripcion: descripcion.trim(),
      urls_multimedia,
      etiquetas,
      total_me_gusta: 0,
      me_gusta_por: [],
      comentarios: [],
      fecha_creacion: new Date()
    };
    const result = await db.collection('publicaciones_sociales').insertOne(doc);
    res.status(201).json({ ok: true, id: result.insertedId, data: doc });
  } catch (err) {
    return manejarErrorMongo(res, err, 'POST /publicaciones');
  }
});

// Editar publicación propia
router.put('/publicaciones/:id', verificarToken, async (req, res) => {
  if (!ObjectId.isValid(req.params.id)) {
    return res.status(400).json({ ok: false, mensaje: 'ID de publicación inválido.' });
  }

  const { descripcion, urls_multimedia, etiquetas } = req.body || {};
  const cambios = {};
  if (descripcion !== undefined) cambios.descripcion = descripcion.trim();
  if (urls_multimedia !== undefined) cambios.urls_multimedia = urls_multimedia;
  if (etiquetas !== undefined) cambios.etiquetas = etiquetas;

  if (Object.keys(cambios).length === 0) {
    return res.status(400).json({ ok: false, mensaje: 'Envía al menos un campo para actualizar.' });
  }

  try {
    const db = await getDb();
    const result = await db.collection('publicaciones_sociales').updateOne(
      { _id: new ObjectId(req.params.id), id_usuario: req.usuario.id },
      { $set: cambios }
    );
    if (result.matchedCount === 0) {
      return res.status(404).json({ ok: false, mensaje: 'Publicación no encontrada o no te pertenece.' });
    }
    res.json({ ok: true, mensaje: 'Publicación actualizada.' });
  } catch (err) {
    return manejarErrorMongo(res, err, `PUT /publicaciones/${req.params.id}`);
  }
});

// Eliminar publicación propia
router.delete('/publicaciones/:id', verificarToken, async (req, res) => {
  if (!ObjectId.isValid(req.params.id)) {
    return res.status(400).json({ ok: false, mensaje: 'ID de publicación inválido.' });
  }

  try {
    const db = await getDb();
    const result = await db.collection('publicaciones_sociales').deleteOne({
      _id: new ObjectId(req.params.id),
      id_usuario: req.usuario.id
    });
    if (result.deletedCount === 0) {
      return res.status(404).json({ ok: false, mensaje: 'Publicación no encontrada o no te pertenece.' });
    }
    res.json({ ok: true, mensaje: 'Publicación eliminada.' });
  } catch (err) {
    return manejarErrorMongo(res, err, `DELETE /publicaciones/${req.params.id}`);
  }
});

// Dar o quitar "me gusta"
router.post('/publicaciones/:id/me-gusta', verificarToken, async (req, res) => {
  if (!ObjectId.isValid(req.params.id)) {
    return res.status(400).json({ ok: false, mensaje: 'ID de publicación inválido.' });
  }

  try {
    const db = await getDb();
    const col = db.collection('publicaciones_sociales');
    const _id = new ObjectId(req.params.id);
    const post = await col.findOne({ _id });

    if (!post) return res.status(404).json({ ok: false, mensaje: 'Publicación no encontrada.' });

    const yaDioLike = (post.me_gusta_por || []).includes(req.usuario.id);
    if (yaDioLike) {
      await col.updateOne({ _id }, { $pull: { me_gusta_por: req.usuario.id }, $inc: { total_me_gusta: -1 } });
    } else {
      await col.updateOne({ _id }, { $addToSet: { me_gusta_por: req.usuario.id }, $inc: { total_me_gusta: 1 } });
    }

    res.json({ ok: true, me_gusta: !yaDioLike });
  } catch (err) {
    return manejarErrorMongo(res, err, `POST /publicaciones/${req.params.id}/me-gusta`);
  }
});

// Agregar comentario a una publicación
router.post('/publicaciones/:id/comentarios', verificarToken, async (req, res) => {
  if (!ObjectId.isValid(req.params.id)) {
    return res.status(400).json({ ok: false, mensaje: 'ID de publicación inválido.' });
  }

  const { texto, foto_usuario = null } = req.body || {}; // 👈 Recibir foto_usuario
  if (!texto || !texto.trim()) {
    return res.status(400).json({ ok: false, mensaje: 'El comentario no puede estar vacío.' });
  }

  try {
    const db = await getDb();
    const comentario = {
      id_usuario: req.usuario.id,
      nombre_usuario: req.usuario.nombre,
      foto_usuario,
      texto: texto.trim(),
      fecha_creacion: new Date()
    };

    const result = await db.collection('publicaciones_sociales').updateOne(
      { _id: new ObjectId(req.params.id) },
      { $push: { comentarios: comentario } }
    );

    if (result.matchedCount === 0) {
      return res.status(404).json({ ok: false, mensaje: 'Publicación no encontrada.' });
    }
    res.status(201).json({ ok: true, data: comentario });
  } catch (err) {
    return manejarErrorMongo(res, err, `POST /publicaciones/${req.params.id}/comentarios`);
  }
});

// ==========================================
// 2. RESPALDO Y RESTAURACIÓN DE PUBLICACIONES
// ==========================================

// Exportar publicaciones del usuario en JSON descargable
router.get('/usuarios/me/respaldo-publicaciones', verificarToken, async (req, res) => {
  try {
    const db = await getDb();
    const publicaciones = await db
      .collection('publicaciones_sociales')
      .find({ id_usuario: req.usuario.id })
      .sort({ fecha_creacion: -1 })
      .toArray();

    res.setHeader(
      'Content-Disposition',
      `attachment; filename="respaldo_publicaciones_${req.usuario.id}.json"`
    );
    res.json({
      version: '1.0',
      fecha_exportacion: new Date().toISOString(),
      total_publicaciones: publicaciones.length,
      publicaciones
    });
  } catch (err) {
    return manejarErrorMongo(res, err, 'GET /usuarios/me/respaldo-publicaciones');
  }
});

// Importar/restaurar publicaciones del usuario desde JSON
router.post('/usuarios/me/restaurar-publicaciones', verificarToken, async (req, res) => {
  const { publicaciones } = req.body || {};
  if (!Array.isArray(publicaciones)) {
    return res.status(400).json({
      ok: false,
      codigo: 'RESPALDO_INVALIDO',
      mensaje: 'El archivo de respaldo no tiene el formato correcto (falta "publicaciones").'
    });
  }

  try {
    const db = await getDb();
    const col = db.collection('publicaciones_sociales');
    let restauradas = 0;

    for (const p of publicaciones) {
      if (!p) continue;
      const tieneIdValido = p._id && ObjectId.isValid(p._id);
      const filtro = tieneIdValido
        ? { _id: new ObjectId(p._id), id_usuario: req.usuario.id }
        : { _id: new ObjectId() };

      await col.updateOne(
        filtro,
        {
          $set: {
            id_usuario: req.usuario.id,
            nombre_usuario: req.usuario.nombre,
            descripcion: p.descripcion || '',
            urls_multimedia: Array.isArray(p.urls_multimedia) ? p.urls_multimedia : [],
            etiquetas: Array.isArray(p.etiquetas) ? p.etiquetas : [],
            total_me_gusta: Number(p.total_me_gusta) || 0,
            me_gusta_por: Array.isArray(p.me_gusta_por) ? p.me_gusta_por : [],
            comentarios: Array.isArray(p.comentarios) ? p.comentarios : [],
            fecha_creacion: new Date(p.fecha_creacion || Date.now())
          }
        },
        { upsert: true }
      );
      restauradas++;
    }

    res.json({
      ok: true,
      mensaje: `Respaldo restaurado (${restauradas} publicaciones procesadas).`
    });
  } catch (err) {
    return manejarErrorMongo(res, err, 'POST /usuarios/me/restaurar-publicaciones');
  }
});

// ==========================================
// 3. HISTORIAL DE UBICACIONES GPS
// ==========================================

// A) Guardar una coordenada en el historial
router.post('/historial-gps', async (req, res) => {
  const {
    id_dispositivo_gps,
    lat,
    lng,
    velocidad_kmh = 0,
    bateria = 100,
    fecha_registro
  } = req.body || {};
  const idDispositivo = String(id_dispositivo_gps || '').trim();
  const latitud = Number(lat);
  const longitud = Number(lng);
  if (
    !idDispositivo ||
    lat === undefined || lat === null || String(lat).trim() === '' ||
    lng === undefined || lng === null || String(lng).trim() === '' ||
    !Number.isFinite(latitud) || latitud < -90 || latitud > 90 ||
    !Number.isFinite(longitud) || longitud < -180 || longitud > 180
  ) {
    return res.status(400).json({ ok: false, mensaje: 'Datos faltantes (id_dispositivo_gps, lat, lng).' });
  }
  if (fecha_registro !== undefined && !Number.isFinite(new Date(fecha_registro).getTime())) {
    return res.status(400).json({ ok: false, mensaje: 'La fecha de la señal GPS no es válida.' });
  }

  try {
    const resultado = await guardarHistorialGPS({
      id_dispositivo_gps: idDispositivo,
      lat: latitud,
      lng: longitud,
      velocidad_kmh,
      bateria,
      fecha_registro
    });
    res.status(resultado.guardado ? 201 : 200).json({
      ok: true,
      ...resultado,
      mensaje: resultado.guardado
        ? 'Coordenada guardada en historial.'
        : resultado.motivo === 'senal_antigua'
          ? 'Coordenada omitida porque la señal tiene más de 20 segundos.'
          : 'Coordenada omitida porque el movimiento fue de 5 metros o menos.'
    });
  } catch (err) {
    return manejarErrorMongo(res, err, 'POST /historial-gps');
  }
});

// B) Obtener la ruta/historial del día de hoy para un rastreador
router.get('/historial-gps/:id_dispositivo_gps/hoy', async (req, res) => {
  const { id_dispositivo_gps } = req.params;

  // Rango de fechas: Desde 00:00:00 hasta 23:59:59 de hoy
  const inicioHoy = new Date();
  inicioHoy.setHours(0, 0, 0, 0);

  const finHoy = new Date();
  finHoy.setHours(23, 59, 59, 999);

  try {
    const db = await getDb();
    const puntos = await db
      .collection('historial_gps')
      .find({
        id_dispositivo_gps: String(id_dispositivo_gps).trim(),
        fecha_registro: { $gte: inicioHoy, $lte: finHoy }
      })
      .sort({ fecha_registro: 1 }) // Orden del más antiguo al más reciente
      .limit(1000)
      .toArray();

    res.json({ ok: true, total: puntos.length, data: puntos });
  } catch (err) {
    return manejarErrorMongo(res, err, `GET /historial-gps/${id_dispositivo_gps}/hoy`);
  }
});

// C) Obtener la ruta/historial por fecha específica (YYYY-MM-DD)
router.get('/historial-gps/:id_dispositivo_gps/fecha/:fecha', async (req, res) => {
  const { id_dispositivo_gps, fecha } = req.params;

  try {
    // Convierte la fecha recibida YYYY-MM-DD a rango 00:00:00 - 23:59:59
    const partes = fecha.split('-');
    if (partes.length !== 3) {
      return res.status(400).json({ ok: false, mensaje: 'Formato de fecha inválido. Usa YYYY-MM-DD.' });
    }

    const anio = parseInt(partes[0], 10);
    const mes = parseInt(partes[1], 10) - 1; // Mes en JS es 0-indexed
    const dia = parseInt(partes[2], 10);

    const inicio = new Date(anio, mes, dia, 0, 0, 0, 0);
    const fin = new Date(anio, mes, dia, 23, 59, 59, 999);

    const db = await getDb();
    const puntos = await db
      .collection('historial_gps')
      .find({
        id_dispositivo_gps: String(id_dispositivo_gps).trim(),
        fecha_registro: { $gte: inicio, $lte: fin }
      })
      .sort({ fecha_registro: 1 }) // Orden cronológico (del primero al último del día)
      .limit(2000)
      .toArray();

    res.json({ ok: true, total: puntos.length, data: puntos });
  } catch (err) {
    return manejarErrorMongo(res, err, `GET /historial-gps/${id_dispositivo_gps}/fecha/${fecha}`);
  }
});

module.exports = router;