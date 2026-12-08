const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const pool = require('./tidb');
const { getDb } = require('./mongo');
const { obtenerConexionGPS } = require('./gpsConnections');

const router = express.Router();
const JWT_SECRET = process.env.JWT_SECRET;

// Helper centralizado para detallar errores de TiDB / MySQL
function manejarErrorTidb(res, err, mensajeUsuario, contexto) {
  console.error(`[TiDB ERROR - ${contexto}]`, {
    code: err?.code,
    errno: err?.errno,
    sqlMessage: err?.sqlMessage,
    message: err?.message
  });

  // Errores de red / caída de TiDB
  const erroresConexion = ['ECONNREFUSED', 'ETIMEDOUT', 'PROTOCOL_CONNECTION_LOST', 'ENOTFOUND', 'EHOSTUNREACH'];
  if (erroresConexion.includes(err?.code)) {
    return res.status(503).json({
      ok: false,
      codigo: 'TIDB_NO_DISPONIBLE',
      mensaje: mensajeUsuario,
      detalle: `Sin conexión con TiDB (${err.code}).`
    });
  }

  // Registro duplicado (correo o id_dispositivo_gps)
  if (err?.code === 'ER_DUP_ENTRY') {
    return res.status(409).json({
      ok: false,
      codigo: 'REGISTRO_DUPLICADO',
      mensaje: 'Ya existe un registro con esos datos.',
      detalle: err.sqlMessage
    });
  }

  // Error de llave foránea o tipo de dato inválido
  if (err?.code === 'ER_NO_REFERENCED_ROW_2' || err?.code === 'ER_TRUNCATED_WRONG_VALUE') {
    return res.status(400).json({
      ok: false,
      codigo: 'DATOS_INVALIDOS',
      mensaje: 'Alguno de los datos enviados no tiene el formato correcto.',
      detalle: err.sqlMessage
    });
  }

  // Error genérico de SQL (ej. tabla o columna inexistente)
  return res.status(500).json({
    ok: false,
    codigo: err?.code || 'ERROR_INTERNO_TIDB',
    mensaje: mensajeUsuario,
    detalle: err?.sqlMessage || err?.message || 'Error desconocido en la base de datos.'
  });
}

// Middleware: valida el token JWT sin consultar TiDB
function verificarToken(req, res, next) {
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : null;
  if (!token) {
    return res.status(401).json({
      ok: false,
      codigo: 'TOKEN_FALTANTE',
      mensaje: 'Debes iniciar sesión para realizar esta acción.',
      detalle: 'Falta el encabezado Authorization: Bearer <token>.'
    });
  }
  try {
    req.usuario = jwt.verify(token, JWT_SECRET);
    next();
  } catch (err) {
    return res.status(401).json({
      ok: false,
      codigo: 'TOKEN_INVALIDO',
      mensaje: 'Tu sesión expiró o no es válida. Inicia sesión de nuevo.',
      detalle: err.message
    });
  }
}

// ==========================================
// 1. USUARIOS (Registro, Login, Perfil)
// ==========================================

router.post('/usuarios/registro', async (req, res) => {
  // 1. Agregar 'plan' aquí (por defecto 'free')
  const { nombre, correo, contrasena, plan = 'free' } = req.body || {};
  
  const faltantes = [];
  if (!nombre) faltantes.push('nombre');
  if (!correo) faltantes.push('correo');
  if (!contrasena) faltantes.push('contrasena');

  if (faltantes.length > 0) {
    return res.status(400).json({
      ok: false,
      codigo: 'CAMPOS_FALTANTES',
      mensaje: `Faltan campos obligatorios: ${faltantes.join(', ')}.`,
      detalle: { faltantes }
    });
  }

  if (contrasena.length < 6) {
    return res.status(400).json({
      ok: false,
      codigo: 'CONTRASENA_CORTA',
      mensaje: 'La contraseña debe tener al menos 6 caracteres.'
    });
  }

  let conn;
  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();

    const hash = await bcrypt.hash(contrasena, 10);

    // 2. Agregar la columna 'plan' en la consulta INSERT
    const [result] = await conn.query(
      'INSERT INTO usuarios (nombre, correo, contrasena_hash, rol, plan) VALUES (?, ?, ?, ?, ?)',
      [nombre.trim(), correo.toLowerCase().trim(), hash, 'dueno', plan]
    );
    const idUsuario = result.insertId;

    await conn.query('INSERT INTO billeteras (id_usuario, saldo_petcoins) VALUES (?, 0)', [idUsuario]);

    await conn.commit();
    res.status(201).json({ ok: true, id_usuario: idUsuario, mensaje: 'Usuario registrado correctamente.' });
  } catch (err) {
    if (conn) await conn.rollback().catch(() => {});
    if (err.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({
        ok: false,
        codigo: 'CORREO_DUPLICADO',
        mensaje: 'Ese correo ya está registrado.',
        detalle: err.sqlMessage
      });
    }
    return manejarErrorTidb(
      res,
      err,
      'No pudimos completar tu registro por ahora. Intenta de nuevo en unos minutos.',
      'POST /usuarios/registro'
    );
  } finally {
    if (conn) conn.release();
  }
});

router.post('/usuarios/login', async (req, res) => {
  const { correo, contrasena } = req.body || {};
  if (!correo || !contrasena) {
    return res.status(400).json({
      ok: false,
      codigo: 'CREDENCIALES_INCOMPLETAS',
      mensaje: 'Ingresa tu correo y contraseña.'
    });
  }

  try {
    // 1. Agregar 'plan' al SELECT
    const [rows] = await pool.query(
      'SELECT id, nombre, correo, contrasena_hash, rol, plan, estado, intentos_fallidos, bloqueado_hasta FROM usuarios WHERE correo = ?',
      [correo.toLowerCase().trim()]
    );

    if (rows.length === 0) {
      return res.status(401).json({
        ok: false,
        codigo: 'CREDENCIALES_INCORRECTAS',
        mensaje: 'Correo o contraseña incorrectos.',
        detalle: 'No existe un usuario con ese correo.'
      });
    }

    const user = rows[0];

    if (user.estado === 'inactivo') {
      return res.status(403).json({
        ok: false,
        codigo: 'CUENTA_INACTIVA',
        mensaje: 'Tu cuenta se encuentra inactiva.'
      });
    }

    if (user.bloqueado_hasta && new Date(user.bloqueado_hasta) > new Date()) {
      return res.status(423).json({
        ok: false,
        codigo: 'CUENTA_BLOQUEADA',
        mensaje: 'Cuenta bloqueada temporalmente por intentos fallidos. Intenta en unos minutos.',
        detalle: `Bloqueada hasta: ${user.bloqueado_hasta}`
      });
    }

    const valida = await bcrypt.compare(contrasena, user.contrasena_hash);
    if (!valida) {
      const intentos = user.intentos_fallidos + 1;
      const bloquear = intentos >= 5;
      await pool.query(
        `UPDATE usuarios
         SET intentos_fallidos = ?,
             bloqueado_hasta = ${bloquear ? 'DATE_ADD(NOW(), INTERVAL 15 MINUTE)' : 'NULL'}
         WHERE id = ?`,
        [bloquear ? 0 : intentos, user.id]
      );
      return res.status(401).json({
        ok: false,
        codigo: bloquear ? 'CUENTA_BLOQUEADA' : 'CREDENCIALES_INCORRECTAS',
        mensaje: bloquear
          ? 'Superaste los 5 intentos fallidos. Cuenta bloqueada por 15 minutos.'
          : `Correo o contraseña incorrectos (intento ${intentos} de 5).`
      });
    }

    await pool.query(
      'UPDATE usuarios SET intentos_fallidos = 0, bloqueado_hasta = NULL WHERE id = ?',
      [user.id]
    );

    const token = jwt.sign(
      { id: user.id, rol: user.rol, nombre: user.nombre },
      JWT_SECRET,
      { expiresIn: '7d' }
    );

    // 2. Incluir 'plan' en la respuesta JSON
    res.json({
      ok: true,
      token,
      usuario: { id: user.id, nombre: user.nombre, correo: user.correo, rol: user.rol, plan: user.plan || 'free' }
    });
  } catch (err) {
    return manejarErrorTidb(
      res,
      err,
      'No pudimos iniciar tu sesión por ahora. Intenta de nuevo en unos minutos.',
      'POST /usuarios/login'
    );
  }
});

// Helper para formatear usuario a JSON con foto en Base64
function formatearUsuario(user) {
  if (!user) return null;
  const { contrasena_hash, imagen, ...resto } = user;
  return {
    ...resto,
    imagen_base64: imagen ? imagen.toString('base64') : null
  };
}

router.get('/usuarios/me', verificarToken, async (req, res) => {
  try {
    // Agregar 'plan' aquí
    const [rows] = await pool.query(
      'SELECT id, nombre, correo, rol, plan, imagen, fecha_creacion FROM usuarios WHERE id = ?',
      [req.usuario.id]
    );
    if (rows.length === 0) {
      return res.status(404).json({
        ok: false,
        codigo: 'USUARIO_NO_ENCONTRADO',
        mensaje: 'Usuario no encontrado.'
      });
    }
    res.json({ ok: true, data: formatearUsuario(rows[0]) });
  } catch (err) {
    return manejarErrorTidb(
      res,
      err,
      'No pudimos cargar tu perfil por ahora. Intenta de nuevo en unos minutos.',
      'GET /usuarios/me'
    );
  }
});

router.put('/usuarios/me', verificarToken, async (req, res) => {
  // 1. Agregar 'plan' aquí
  const { nombre, correo, contrasena, imagen_base64, plan } = req.body || {};

  if (!nombre && !correo && !contrasena && !imagen_base64 && !plan) {
    return res.status(400).json({
      ok: false,
      codigo: 'SIN_CAMBIOS',
      mensaje: 'Envía al menos un campo para actualizar (nombre, correo, contrasena, imagen_base64 o plan).'
    });
  }

  if (contrasena && contrasena.length < 6) {
    return res.status(400).json({
      ok: false,
      codigo: 'CONTRASENA_CORTA',
      mensaje: 'La nueva contraseña debe tener al menos 6 caracteres.'
    });
  }

  try {
    const hash = contrasena ? await bcrypt.hash(contrasena, 10) : null;
    const imagenBuffer = imagen_base64 ? Buffer.from(imagen_base64.replace(/^data:image\/\w+;base64,/, ''), 'base64') : null;

    // 2. Agregar 'plan = COALESCE(?, plan)' en la consulta UPDATE
    const [result] = await pool.query(
      `UPDATE usuarios
       SET nombre = COALESCE(?, nombre),
           correo = COALESCE(?, correo),
           contrasena_hash = COALESCE(?, contrasena_hash),
           imagen = COALESCE(?, imagen),
           plan = COALESCE(?, plan)
       WHERE id = ?`,
      [
        nombre ? nombre.trim() : null,
        correo ? correo.toLowerCase().trim() : null,
        hash,
        imagenBuffer,
        plan ? plan.trim() : null,
        req.usuario.id
      ]
    );

    if (result.affectedRows === 0) {
      return res.status(404).json({
        ok: false,
        codigo: 'USUARIO_NO_ENCONTRADO',
        mensaje: 'Usuario no encontrado.'
      });
    }

    res.json({ ok: true, mensaje: 'Perfil actualizado correctamente.' });
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({
        ok: false,
        codigo: 'CORREO_DUPLICADO',
        mensaje: 'Ese correo ya está en uso por otra cuenta.',
        detalle: err.sqlMessage
      });
    }
    return manejarErrorTidb(
      res,
      err,
      'No pudimos actualizar tu perfil por ahora. Intenta de nuevo en unos minutos.',
      'PUT /usuarios/me'
    );
  }
});

// Eliminar cuenta del usuario autenticado (borra también sus mascotas y billetera por ON DELETE CASCADE)
router.delete('/usuarios/me', verificarToken, async (req, res) => {
  let cuentaEliminada = false;

  try {
    const [result] = await pool.query(
      'DELETE FROM usuarios WHERE id = ?',
      [req.usuario.id]
    );
    cuentaEliminada = result.affectedRows > 0;
  } catch (err) {
    return manejarErrorTidb(
      res,
      err,
      'No pudimos eliminar tu cuenta por ahora. Intenta de nuevo en unos minutos.',
      'DELETE /usuarios/me'
    );
  }

  try {
    const db = await getDb();
    const valoresIdUsuario = [req.usuario.id, String(req.usuario.id)];
    const idUsuarioNumerico = Number(req.usuario.id);
    if (Number.isSafeInteger(idUsuarioNumerico)) {
      valoresIdUsuario.push(idUsuarioNumerico);
    }

    const resultadoMongo = await db.collection('publicaciones_sociales').deleteMany({
      id_usuario: { $in: [...new Set(valoresIdUsuario)] }
    });

    if (!cuentaEliminada && resultadoMongo.deletedCount === 0) {
      return res.status(404).json({
        ok: false,
        codigo: 'USUARIO_NO_ENCONTRADO',
        mensaje: 'Usuario no encontrado.'
      });
    }

    res.json({
      ok: true,
      publicaciones_eliminadas: resultadoMongo.deletedCount,
      mensaje: resultadoMongo.deletedCount > 0
        ? cuentaEliminada
          ? 'Cuenta y publicaciones eliminadas correctamente.'
          : 'Cuenta ya eliminada; se limpiaron sus publicaciones pendientes.'
        : 'Cuenta eliminada correctamente; no se encontraron publicaciones para borrar.'
    });
  } catch (err) {
    console.error('[MongoDB ERROR - DELETE /usuarios/me]', err.message);
    return res.status(503).json({
      ok: false,
      codigo: 'ELIMINACION_PARCIAL',
      cuenta_eliminada: cuentaEliminada,
      publicaciones_eliminadas: false,
      mensaje: cuentaEliminada
        ? 'La cuenta se eliminó, pero no se pudieron borrar sus publicaciones en MongoDB. Reintenta la eliminación para completar la limpieza.'
        : 'No se pudieron eliminar las publicaciones de MongoDB. Intenta de nuevo.'
    });
  }
});

// ==========================================
// 2. MASCOTAS (CRUD + Zona Segura)
// ==========================================

// Convierte texto Base64 recibido de Android a Buffer para TiDB
function base64ABuffer(base64Str) {
  if (!base64Str) return null;
  const limpio = base64Str.replace(/^data:image\/\w+;base64,/, '');
  return Buffer.from(limpio, 'base64');
}

// Convierte el Buffer de TiDB a texto Base64 para enviarlo a Android
function formatearMascota(row) {
  const { imagen, ...resto } = row;
  return {
    ...resto,
    imagen_base64: imagen ? imagen.toString('base64') : null
  };
}

const GENEROS_MASCOTA = new Map([
  ['macho', 'Macho'],
  ['hembra', 'Hembra'],
  ['otro', 'Otro']
]);

function normalizarGeneroMascota(genero) {
  if (genero === undefined || genero === null || (typeof genero === 'string' && !genero.trim())) return null;
  if (typeof genero !== 'string') return false;

  return GENEROS_MASCOTA.get(genero.trim().toLowerCase()) || false;
}

function normalizarTipoZonaSegura(tipo) {
  if (tipo === undefined || tipo === null || (typeof tipo === 'string' && !tipo.trim())) return null;
  if (typeof tipo !== 'string' || tipo.trim().length > 50) return false;
  return tipo.trim();
}

router.get('/mascotas', verificarToken, async (req, res) => {
  try {
    const [rows] = await pool.query(
      'SELECT * FROM mascotas WHERE id_usuario = ? ORDER BY fecha_creacion DESC',
      [req.usuario.id]
    );
    res.json({ ok: true, total: rows.length, data: rows.map(formatearMascota) });
  } catch (err) {
    return manejarErrorTidb(res, err, 'No pudimos cargar tus mascotas por ahora.', 'GET /mascotas');
  }
});

// POST /mascotas (Crear Mascota)
router.post('/mascotas', verificarToken, async (req, res) => {
  const {
    nombre,
    especie = null,
    raza = null,
    fecha_nacimiento = null,
    peso_kg = null,
    imagen_base64 = null, // <--- 1. Agregado aquí
    id_dispositivo_gps = null,
    zona_segura_lat = null,
    zona_segura_lng = null,
    zona_segura_radio_m = null,
    genero,
    zona_segura_tipo
  } = req.body || {};

  if (!nombre || !nombre.trim()) {
    return res.status(400).json({
      ok: false,
      codigo: 'NOMBRE_REQUERIDO',
      mensaje: 'El nombre de la mascota es obligatorio.'
    });
  }

  const generoNormalizado = normalizarGeneroMascota(genero);
  if (generoNormalizado === false) {
    return res.status(400).json({
      ok: false,
      codigo: 'GENERO_INVALIDO',
      mensaje: 'El género debe ser Macho, Hembra u Otro.'
    });
  }

  const tipoZonaSeguraNormalizado = normalizarTipoZonaSegura(zona_segura_tipo);
  if (tipoZonaSeguraNormalizado === false) {
    return res.status(400).json({
      ok: false,
      codigo: 'ZONA_SEGURA_TIPO_INVALIDO',
      mensaje: 'El tipo de zona segura debe ser texto de hasta 50 caracteres.'
    });
  }

  const imagenBuffer = imagen_base64 ? Buffer.from(imagen_base64.replace(/^data:image\/\w+;base64,/, ''), 'base64') : null;

  try {
    const [result] = await pool.query(
      `INSERT INTO mascotas
       (id_usuario, nombre, especie, raza, fecha_nacimiento, peso_kg, imagen, id_dispositivo_gps, zona_segura_lat, zona_segura_lng, zona_segura_radio_m, genero, zona_segura_tipo)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        req.usuario.id, nombre.trim(), especie, raza, fecha_nacimiento,
        peso_kg, imagenBuffer, id_dispositivo_gps, zona_segura_lat, zona_segura_lng, zona_segura_radio_m,
        generoNormalizado, tipoZonaSeguraNormalizado
      ]
    );
    res.status(201).json({ ok: true, id_mascota: result.insertId, mensaje: 'Mascota registrada.' });
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({
        ok: false,
        codigo: 'GPS_DUPLICADO',
        mensaje: 'Ese dispositivo GPS ya está vinculado a otra mascota.',
        detalle: err.sqlMessage
      });
    }
    return manejarErrorTidb(
      res,
      err,
      'No pudimos registrar la mascota por ahora. Intenta de nuevo en unos minutos.',
      'POST /mascotas'
    );
  }
});

// PUT /mascotas/:id (Actualizar Mascota)
router.put('/mascotas/:id', verificarToken, async (req, res) => {
  const {
    nombre, especie, raza, fecha_nacimiento, peso_kg, imagen_base64,
    id_dispositivo_gps, zona_segura_lat, zona_segura_lng, zona_segura_radio_m,
    genero, zona_segura_tipo
  } = req.body || {};

  const generoNormalizado = normalizarGeneroMascota(genero);
  if (generoNormalizado === false) {
    return res.status(400).json({
      ok: false,
      codigo: 'GENERO_INVALIDO',
      mensaje: 'El género debe ser Macho, Hembra u Otro.'
    });
  }

  const tipoZonaSeguraNormalizado = normalizarTipoZonaSegura(zona_segura_tipo);
  if (tipoZonaSeguraNormalizado === false) {
    return res.status(400).json({
      ok: false,
      codigo: 'ZONA_SEGURA_TIPO_INVALIDO',
      mensaje: 'El tipo de zona segura debe ser texto de hasta 50 caracteres.'
    });
  }

  const imagenBuffer = imagen_base64 ? Buffer.from(imagen_base64.replace(/^data:image\/\w+;base64,/, ''), 'base64') : null;

  // Si viene texto se guarda; si viene vacío "" o null, asigna NULL en SQL para vaciar el campo
  const gpsValue = (id_dispositivo_gps && typeof id_dispositivo_gps === 'string' && id_dispositivo_gps.trim() !== '') 
    ? id_dispositivo_gps.trim() 
    : null;

  try {
    const [result] = await pool.query(
      `UPDATE mascotas
       SET nombre = COALESCE(?, nombre),
           especie = COALESCE(?, especie),
           raza = COALESCE(?, raza),
           fecha_nacimiento = COALESCE(?, fecha_nacimiento),
           peso_kg = COALESCE(?, peso_kg),
           imagen = COALESCE(?, imagen),
           id_dispositivo_gps = ?,
           zona_segura_lat = COALESCE(?, zona_segura_lat),
           zona_segura_lng = COALESCE(?, zona_segura_lng),
           zona_segura_radio_m = COALESCE(?, zona_segura_radio_m),
           genero = IF(?, ?, genero),
           zona_segura_tipo = IF(?, ?, zona_segura_tipo)
       WHERE id = ? AND id_usuario = ?`,
      [
        nombre, especie, raza, fecha_nacimiento, peso_kg, imagenBuffer,
        gpsValue, zona_segura_lat, zona_segura_lng, zona_segura_radio_m,
        genero !== undefined, generoNormalizado,
        zona_segura_tipo !== undefined, tipoZonaSeguraNormalizado,
        req.params.id, req.usuario.id
      ]
    );

    if (result.affectedRows === 0) {
      return res.status(404).json({
        ok: false,
        codigo: 'MASCOTA_NO_ENCONTRADA',
        mensaje: 'No encontramos esa mascota o no pertenece a tu cuenta.'
      });
    }
    res.json({ ok: true, mensaje: 'Mascota actualizada.' });
  } catch (err) {
    return manejarErrorTidb(
      res,
      err,
      'No pudimos actualizar la mascota por ahora. Intenta de nuevo en unos minutos.',
      `PUT /mascotas/${req.params.id}`
    );
  }
});

router.delete('/mascotas/:id', verificarToken, async (req, res) => {
  try {
    const [result] = await pool.query(
      'DELETE FROM mascotas WHERE id = ? AND id_usuario = ?',
      [req.params.id, req.usuario.id]
    );
    if (result.affectedRows === 0) {
      return res.status(404).json({
        ok: false,
        codigo: 'MASCOTA_NO_ENCONTRADA',
        mensaje: 'No encontramos esa mascota o no pertenece a tu cuenta.'
      });
    }
    res.json({ ok: true, mensaje: 'Mascota eliminada.' });
  } catch (err) {
    return manejarErrorTidb(
      res,
      err,
      'No pudimos eliminar la mascota por ahora. Intenta de nuevo en unos minutos.',
      `DELETE /mascotas/${req.params.id}`
    );
  }
});

// ==========================================
// 3. RESPALDO INDIVIDUAL (Exportar e Importar con Fotos)
// ==========================================

// EXPORTAR RESPALDO (.json)
router.get('/usuarios/me/respaldo', verificarToken, async (req, res) => {
  try {
    const [[usuarioRow]] = await pool.query(
      'SELECT id, nombre, correo, rol, imagen, fecha_creacion FROM usuarios WHERE id = ?',
      [req.usuario.id]
    );
    if (!usuarioRow) {
      return res.status(404).json({
        ok: false,
        codigo: 'USUARIO_NO_ENCONTRADO',
        mensaje: 'No se encontró tu cuenta para generar el respaldo.'
      });
    }

    // Reutiliza tu helper para convertir 'imagen' (Buffer) a 'imagen_base64'
    const usuario = formatearUsuario(usuarioRow);

    // Consulta de mascotas sin 'id_dispositivo_gps'
    const [mascotasRows] = await pool.query(
      `SELECT id, nombre, especie, raza, fecha_nacimiento, peso_kg, imagen,
              zona_segura_lat, zona_segura_lng, zona_segura_radio_m, genero, zona_segura_tipo
       FROM mascotas WHERE id_usuario = ?`,
      [req.usuario.id]
    );

    const mascotas = mascotasRows.map(formatearMascota);

    const respaldo = {
      version: '1.0',
      fecha_exportacion: new Date().toISOString(),
      usuario,
      mascotas
    };

    res.setHeader('Content-Disposition', `attachment; filename="respaldo_huellitas_${req.usuario.id}.json"`);
    res.json(respaldo);
  } catch (err) {
    return manejarErrorTidb(
      res,
      err,
      'No pudimos generar tu respaldo por ahora. Intenta de nuevo en unos minutos.',
      'GET /usuarios/me/respaldo'
    );
  }
});

// RESTAURAR RESPALDO (.json) -> Actualiza perfil (nombre y foto) e importa mascotas
router.post('/usuarios/me/restaurar', verificarToken, async (req, res) => {
  const { usuario, mascotas } = req.body || {};
  if (!Array.isArray(mascotas)) {
    return res.status(400).json({
      ok: false,
      codigo: 'RESPALDO_INVALIDO',
      mensaje: 'El archivo de respaldo no tiene el formato correcto.',
      detalle: 'Se esperaba un arreglo en la propiedad "mascotas".'
    });
  }

  const mascotasNormalizadas = [];
  for (const mascota of mascotas) {
    if (!mascota || !mascota.nombre) continue;

    const genero = normalizarGeneroMascota(mascota.genero);
    if (genero === false) {
      return res.status(400).json({
        ok: false,
        codigo: 'RESPALDO_INVALIDO',
        mensaje: 'El respaldo contiene un género no válido para una mascota.'
      });
    }

    const zonaSeguraTipo = normalizarTipoZonaSegura(mascota.zona_segura_tipo);
    if (zonaSeguraTipo === false) {
      return res.status(400).json({
        ok: false,
        codigo: 'RESPALDO_INVALIDO',
        mensaje: 'El respaldo contiene un tipo de zona segura no válido.'
      });
    }

    mascotasNormalizadas.push({ ...mascota, genero, zona_segura_tipo: zonaSeguraTipo });
  }

  let conn;
  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();

    // 1. Restaurar nombre e imagen del usuario si vienen en el respaldo
    let perfilActualizado = false;
    if (usuario && typeof usuario === 'object') {
      const nombreLimpio =
        typeof usuario.nombre === 'string' && usuario.nombre.trim() !== ''
          ? usuario.nombre.trim()
          : null;
      const imagenUsuarioBuffer = base64ABuffer(usuario.imagen_base64);

      if (nombreLimpio || imagenUsuarioBuffer) {
        await conn.query(
          `UPDATE usuarios
           SET nombre = COALESCE(?, nombre),
               imagen = COALESCE(?, imagen)
           WHERE id = ?`,
          [nombreLimpio, imagenUsuarioBuffer, req.usuario.id]
        );
        perfilActualizado = true;
      }
    }

    // 2. Restaurar mascotas (sin id_dispositivo_gps para evitar ER_DUP_ENTRY)
    let restauradas = 0;
    for (const m of mascotasNormalizadas) {
      const imagenBuffer = base64ABuffer(m.imagen_base64);

      await conn.query(
        `INSERT INTO mascotas
         (id_usuario, nombre, especie, raza, fecha_nacimiento, peso_kg, imagen, id_dispositivo_gps, zona_segura_lat, zona_segura_lng, zona_segura_radio_m, genero, zona_segura_tipo)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          req.usuario.id,
          m.nombre.trim(),
          m.especie || 'Perro',
          m.raza || null,
          m.fecha_nacimiento ? String(m.fecha_nacimiento).slice(0, 10) : null,
          m.peso_kg || null,
          imagenBuffer,
          null,
          m.zona_segura_lat || null,
          m.zona_segura_lng || null,
          m.zona_segura_radio_m || null,
          m.genero,
          m.zona_segura_tipo
        ]
      );
      restauradas++;
    }

    await conn.commit();
    res.json({
      ok: true,
      perfil_actualizado: perfilActualizado,
      mascotas_restauradas: restauradas,
      mensaje: `Respaldo restaurado correctamente (${restauradas} mascotas importadas${perfilActualizado ? ' y perfil actualizado' : ''}).`
    });
  } catch (err) {
    if (conn) await conn.rollback().catch(() => {});
    return manejarErrorTidb(
      res,
      err,
      'No se pudo completar la restauración del respaldo.',
      'POST /usuarios/me/restaurar'
    );
  } finally {
    if (conn) conn.release();
  }
});

router.post('/gps/comando', verificarToken, async (req, res) => {
  const {
    id_dispositivo_gps,
    tipo_comando = 'INTERVALO',
    intervalo_segundos,
    modo_reposo
  } = req.body || {};

  const idDispositivo = typeof id_dispositivo_gps === 'string'
    ? id_dispositivo_gps.trim()
    : '';

  const tiposPermitidos = ['INTERVALO', 'REBOOT', 'UBICACION_INMEDIATA', 'MODO_REPOSO'];
  const tipoUpper = String(tipo_comando).toUpperCase().trim();

  if (!idDispositivo || idDispositivo.length > 64 || !tiposPermitidos.includes(tipoUpper)) {
    return res.status(400).json({
      ok: false,
      codigo: 'PARAMETROS_INVALIDOS',
      mensaje: 'Indica un dispositivo GPS y un tipo de comando válido (INTERVALO, REBOOT, UBICACION_INMEDIATA, MODO_REPOSO).'
    });
  }

  // 1. Construir el comando específico y mensaje de respuesta según la acción
  let comando = '';
  let mensajeExito = '';

  if (tipoUpper === 'INTERVALO') {
    const intervalosPermitidos = [2, 10, 30];
    if (!Number.isInteger(intervalo_segundos) || !intervalosPermitidos.includes(intervalo_segundos)) {
      return res.status(400).json({
        ok: false,
        codigo: 'INTERVALO_INVALIDO',
        mensaje: 'Para el comando INTERVALO, indica un valor válido: 2, 10 o 30 segundos.'
      });
    }
    comando = `8050000 ${intervalo_segundos}\r\n`;
    mensajeExito = `Comando enviado para cambiar el intervalo a ${intervalo_segundos} segundos.`;

  } else if (tipoUpper === 'REBOOT') {
    comando = 'REBOOT\r\n';
    mensajeExito = 'Comando enviado para reiniciar el rastreador GPS.';

  } else if (tipoUpper === 'UBICACION_INMEDIATA') {
    comando = 'CQ\r\n';
    mensajeExito = 'Comando enviado para solicitar la ubicación inmediata de la mascota.';

  } else if (tipoUpper === 'MODO_REPOSO') {
    const modosPermitidos = [1, 2]; // 1 = Continuo, 2 = Reposo por movimiento (Ahorro inteligente)
    if (!Number.isInteger(modo_reposo) || !modosPermitidos.includes(modo_reposo)) {
      return res.status(400).json({
        ok: false,
        codigo: 'MODO_REPOSO_INVALIDO',
        mensaje: 'Para MODO_REPOSO indica 1 (Modo continuo) o 2 (Reposo por movimiento).'
      });
    }
    comando = `WORK0000 ${modo_reposo}\r\n`;
    mensajeExito = modo_reposo === 2
      ? 'Comando enviado para activar el Modo Ahorro Inteligente (Reposo por movimiento).'
      : 'Comando enviado para activar el Modo Continuo.';
  }

  // 2. Verificar que el dispositivo le pertenezca a una mascota del usuario autenticado en TiDB
  let dispositivos;
  try {
    [dispositivos] = await pool.query(
      'SELECT id FROM mascotas WHERE id_usuario = ? AND id_dispositivo_gps = ? LIMIT 1',
      [req.usuario.id, idDispositivo]
    );
  } catch (err) {
    return manejarErrorTidb(
      res,
      err,
      'No pudimos verificar el dispositivo GPS por ahora.',
      'POST /gps/comando'
    );
  }

  if (dispositivos.length === 0) {
    return res.status(404).json({
      ok: false,
      codigo: 'GPS_NO_ENCONTRADO',
      mensaje: 'No encontramos ese dispositivo GPS en tu cuenta.'
    });
  }

  // 3. Verificar que el dispositivo tenga una conexión TCP Socket activa
  const socket = obtenerConexionGPS(idDispositivo);
  if (!socket || socket.destroyed || !socket.writable) {
    return res.status(404).json({
      ok: false,
      codigo: 'GPS_NO_CONECTADO',
      mensaje: 'El GPS no está conectado en este momento. Asegúrate de que esté encendido.'
    });
  }

  // 4. Escribir el comando por el puerto Socket TCP
  try {
    await new Promise((resolve, reject) => {
      try {
        socket.write(comando, (err) => {
          if (err) reject(err);
          else resolve();
        });
      } catch (err) {
        reject(err);
      }
    });
    return res.json({
      ok: true,
      mensaje: mensajeExito
    });
  } catch (err) {
    console.error(`[TCP ERROR - POST /gps/comando - dispositivo ${idDispositivo}]`, err.message);
    return res.status(502).json({
      ok: false,
      codigo: 'GPS_COMANDO_NO_ENVIADO',
      mensaje: 'No se pudo enviar el comando al GPS.'
    });
  }
});

module.exports = router;
