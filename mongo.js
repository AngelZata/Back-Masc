const dns = require('dns');
dns.setServers(['8.8.8.8', '1.1.1.1']);
const { MongoClient } = require('mongodb');

const uri = process.env.MONGO_URI;
const dbName = process.env.MONGO_DB || 'huellitas';

const client = new MongoClient(uri, {
  serverSelectionTimeoutMS: 5000,
  connectTimeoutMS: 5000
});

let dbInstance = null;
const escriturasGpsPorDispositivo = new Map();
const DISTANCIA_MINIMA_HISTORIAL_METROS = 5;
const TOLERANCIA_COMPARACION_METROS = 1e-9;
const MAX_ANTIGUEDAD_SENAL_GPS_MS = 20 * 1000;

function esSenalGPSReciente(fechaRegistro, ahora = Date.now()) {
  const timestamp = new Date(fechaRegistro).getTime();
  const edad = ahora - timestamp;
  return Number.isFinite(timestamp)
    && edad >= -MAX_ANTIGUEDAD_SENAL_GPS_MS
    && edad <= MAX_ANTIGUEDAD_SENAL_GPS_MS;
}

function calcularDistanciaMetros(lat1, lng1, lat2, lng2) {
  const radioTierraMetros = 6371000;
  const diferenciaLat = (lat2 - lat1) * Math.PI / 180;
  const diferenciaLng = (lng2 - lng1) * Math.PI / 180;
  const latitud1 = lat1 * Math.PI / 180;
  const latitud2 = lat2 * Math.PI / 180;
  const a = Math.sin(diferenciaLat / 2) ** 2
    + Math.cos(latitud1) * Math.cos(latitud2) * Math.sin(diferenciaLng / 2) ** 2;
  return radioTierraMetros * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

async function getDb() {
  if (dbInstance) return dbInstance;
  await client.connect();
  dbInstance = client.db(dbName);

  // 🚀 CREAR ÍNDICE TTL AUTOMÁTICO (Borra registros tras 30 días)
  try {
    await dbInstance.collection('historial_gps').createIndex(
      { fecha_registro: 1 },
      { expireAfterSeconds: 2592000 } // 30 días en segundos
    );
    console.log('[MongoDB] Índice TTL para historial GPS verificado.');
  } catch (err) {
    console.error('[MongoDB Warning] No se pudo verificar el índice TTL:', err.message);
  }

  try {
    await dbInstance.collection('historial_gps').createIndex(
      { id_dispositivo_gps: 1, fecha_registro: -1 }
    );
    console.log('[MongoDB] Índice para consultar historial GPS verificado.');
  } catch (err) {
    console.error('[MongoDB Warning] No se pudo verificar el índice de historial GPS:', err.message);
  }

  return dbInstance;
}

async function guardarHistorialGPS(posicion) {
  const idDispositivo = String(posicion.id_dispositivo_gps || '').trim();
  const lat = Number(posicion.lat);
  const lng = Number(posicion.lng);
  const fechaRegistro = posicion.fecha_registro ? new Date(posicion.fecha_registro) : new Date();

  if (
    !idDispositivo ||
    !Number.isFinite(lat) || lat < -90 || lat > 90 ||
    !Number.isFinite(lng) || lng < -180 || lng > 180 ||
    !Number.isFinite(fechaRegistro.getTime())
  ) {
    throw new TypeError('Los datos de ubicación GPS no son válidos.');
  }

  const escrituraAnterior = escriturasGpsPorDispositivo.get(idDispositivo);
  const escrituraActual = (escrituraAnterior || Promise.resolve())
    .catch(() => undefined)
    .then(async () => {
      if (!esSenalGPSReciente(fechaRegistro)) {
        return {
          guardado: false,
          motivo: 'senal_antigua',
          edad_segundos: Math.floor((Date.now() - fechaRegistro.getTime()) / 1000)
        };
      }

      const db = await getDb();
      const historial = db.collection('historial_gps');
      const ultimaPosicion = await historial.findOne(
        { id_dispositivo_gps: idDispositivo },
        { sort: { fecha_registro: -1, _id: -1 }, projection: { lat: 1, lng: 1 } }
      );

      let distanciaMetros = null;
      if (ultimaPosicion && Number.isFinite(ultimaPosicion.lat) && Number.isFinite(ultimaPosicion.lng)) {
        distanciaMetros = calcularDistanciaMetros(ultimaPosicion.lat, ultimaPosicion.lng, lat, lng);
        if (distanciaMetros <= DISTANCIA_MINIMA_HISTORIAL_METROS + TOLERANCIA_COMPARACION_METROS) {
          return {
            guardado: false,
            motivo: 'movimiento_menor_a_5m',
            distancia_m: Number(distanciaMetros.toFixed(2))
          };
        }
      }

      await historial.insertOne({
        id_dispositivo_gps: idDispositivo,
        ubicacion: {
          type: 'Point',
          coordinates: [lng, lat]
        },
        lat,
        lng,
        velocidad_kmh: Number(posicion.velocidad_kmh ?? 0),
        bateria: posicion.bateria ?? 100,
        fecha_registro: fechaRegistro
      });

      return {
        guardado: true,
        motivo: null,
        distancia_m: distanciaMetros === null ? null : Number(distanciaMetros.toFixed(2))
      };
    });

  escriturasGpsPorDispositivo.set(idDispositivo, escrituraActual);
  try {
    return await escrituraActual;
  } finally {
    if (escriturasGpsPorDispositivo.get(idDispositivo) === escrituraActual) {
      escriturasGpsPorDispositivo.delete(idDispositivo);
    }
  }
}

// Intenta conectar al arrancar sin tumbar el servidor si falla
getDb()
  .then(() => console.log('[MongoDB] Conectado a Atlas'))
  .catch((err) => console.error('[MongoDB] Sin conexión inicial:', err.message));

module.exports = { getDb, guardarHistorialGPS, esSenalGPSReciente };