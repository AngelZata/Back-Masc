require('dotenv').config();
const net = require('net');
const express = require('express');
const cors = require('cors');

const { getDb, guardarHistorialGPS, esSenalGPSReciente } = require('./mongo');
const rutasTidb = require('./rutasTidb');
const rutasMongo = require('./rutasMongo');
const { registrarConexionGPS, quitarConexionGPS } = require('./gpsConnections');

const app = express();
app.use(cors());
app.use(express.json({ limit: '5mb' }));
app.use('/api', rutasTidb);
app.use('/api', rutasMongo);

const TCP_PORT = 5013;
const HTTP_PORT = 3000;

const latestPositions = new Map();
let socketSeq = 0;

function parseNmeaCoord(coordStr, direction) {
  const raw = parseFloat(coordStr);
  const degrees = Math.floor(raw / 100);
  const minutes = raw - degrees * 100;
  let decimal = degrees + minutes / 60;
  if (direction === 'S' || direction === 'W') decimal = -decimal;
  return Number(decimal.toFixed(6));
}

// SinoTrack V1 envía la hora UTC como HHMMSS y la fecha como DDMMYY.
function parseFechaGps(time, date) {
  if (!/^\d{6}$/.test(time) || !/^\d{6}$/.test(date)) return null;

  const hora = Number(time.slice(0, 2));
  const minuto = Number(time.slice(2, 4));
  const segundo = Number(time.slice(4, 6));
  const dia = Number(date.slice(0, 2));
  const mes = Number(date.slice(2, 4));
  const anioCorto = Number(date.slice(4, 6));
  const anio = anioCorto >= 70 ? 1900 + anioCorto : 2000 + anioCorto;
  const fecha = new Date(Date.UTC(anio, mes - 1, dia, hora, minuto, segundo));

  if (
    fecha.getUTCFullYear() !== anio ||
    fecha.getUTCMonth() !== mes - 1 ||
    fecha.getUTCDate() !== dia ||
    fecha.getUTCHours() !== hora ||
    fecha.getUTCMinutes() !== minuto ||
    fecha.getUTCSeconds() !== segundo
  ) {
    return null;
  }

  return fecha;
}

function parseSinoTrackPacket(rawData) {
  const clean = rawData.trim();
  if (!clean.startsWith('*HQ,') || !clean.endsWith('#')) return null;

  const parts = clean.slice(1, -1).split(',');
  // V1 = trama estándar de ubicación GPS; se ignoran tramas V6 (datos SIM/ICCID)
  if (parts.length < 13 || parts[2] !== 'V1') return null;

  const deviceId = parts[1]; // 7026167517
  if (parts[4] !== 'A') return null; // 'A' = posición GPS válida

  const fechaGps = parseFechaGps(parts[3], parts[11]);
  if (!fechaGps) return null;

  const lat = parseNmeaCoord(parts[5], parts[6]);
  const lng = parseNmeaCoord(parts[7], parts[8]);
  if (!parts[1] || !Number.isFinite(lat) || lat < -90 || lat > 90 || !Number.isFinite(lng) || lng < -180 || lng > 180) {
    return null;
  }
  const speedKmh = Number(((parseFloat(parts[9]) || 0) * 1.852).toFixed(2));
  const lastField = parseInt(parts[parts.length - 1], 10);
  const battery = !Number.isNaN(lastField) && lastField <= 100 ? lastField : null;

  return {
    deviceId,
    lat,
    lng,
    speedKmh,
    battery,
    updatedAt: fechaGps.toISOString()
  };
}

// 1. SERVIDOR TCP CON ACUMULADOR DE TRAMAS Y LOGS DE CICLO DE VIDA
const tcpServer = net.createServer((socket) => {
  const connId = ++socketSeq;
  const peer = `${socket.remoteAddress}:${socket.remotePort}`;
  const ts = () => new Date().toISOString();
  let tcpBuffer = '';
  let deviceIdCurrent = null;

  console.log(`[${ts()}] [TCP #${connId}] CONECTADO desde ${peer}`);
  socket.setTimeout(60000);

  socket.on('data', (chunk) => {
    console.log(`[${ts()}] [TCP #${connId}] DATA (${chunk.length}B) desde ${peer}`);
    tcpBuffer += chunk.toString('utf8');

    let endIdx;
    while ((endIdx = tcpBuffer.indexOf('#')) !== -1) {
      const rawPacket = tcpBuffer.slice(0, endIdx + 1).trim();
      tcpBuffer = tcpBuffer.slice(endIdx + 1);

      const startIdx = rawPacket.indexOf('*HQ,');
      if (startIdx === -1) continue;

      const cleanPacket = rawPacket.slice(startIdx);
      const parsed = parseSinoTrackPacket(cleanPacket);

      if (!parsed) {
        console.log(`[${ts()}] [TCP #${connId}] TRAMA IGNORADA (no V1 o fix != A): ${cleanPacket}`);
        continue;
      }

      if (deviceIdCurrent !== parsed.deviceId) {
        quitarConexionGPS(deviceIdCurrent, socket);
        deviceIdCurrent = parsed.deviceId;
        registrarConexionGPS(deviceIdCurrent, socket);
      }

      if (!esSenalGPSReciente(parsed.updatedAt)) {
        console.log(`[${ts()}] [TCP #${connId}] TRAMA DESCARTADA por antigüedad (>20s): ${parsed.updatedAt}`);
        continue;
      }

      latestPositions.set(parsed.deviceId, parsed);
      console.log(
        `[${ts()}] [TCP #${connId}] [GPS RECIBIDO] ${parsed.deviceId} -> Lat: ${parsed.lat}, Lng: ${parsed.lng} | Vel: ${parsed.speedKmh} km/h | Bat: ${parsed.battery ?? 'N/A'}%`
      );
      guardarHistorialGPS({
        id_dispositivo_gps: parsed.deviceId,
        lat: parsed.lat,
        lng: parsed.lng,
        velocidad_kmh: parsed.speedKmh,
        bateria: parsed.battery,
        fecha_registro: parsed.updatedAt
      }).catch((err) => {
        console.error(`[${ts()}] [TCP #${connId}] [MongoDB ERROR - historial GPS TCP]`, err.message);
      });
    }
  });

  socket.on('timeout', () => {
    console.log(`[${ts()}] [TCP #${connId}] TIMEOUT de inactividad en ${peer}`);
  });

  socket.on('close', (hadError) => {
    quitarConexionGPS(deviceIdCurrent, socket);
    console.log(`[${ts()}] [TCP #${connId}] CONEXIÓN CERRADA (hadError=${hadError}) desde ${peer}`);
  });

  socket.on('error', (err) => {
    console.error(`[${ts()}] [TCP #${connId}] [TCP ERROR] (${err.code || err.message}) desde ${peer}`);
  });
});

tcpServer.listen(TCP_PORT, '0.0.0.0', () => {
  console.log(`TCP listo escuchando al GPS en puerto ${TCP_PORT}`);
});

// 2. API REST PARA ANDROID STUDIO
app.get('/api/gps/:deviceId/latest', (req, res) => {
  const pos = latestPositions.get(req.params.deviceId);
  if (!pos) {
    return res.status(404).json({ ok: false, message: 'Esperando primera trama GPS válida...' });
  }
  if (!esSenalGPSReciente(pos.updatedAt)) {
    return res.status(404).json({
      ok: false,
      codigo: 'GPS_SENAL_ANTIGUA',
      mensaje: 'No hay una señal GPS recibida en los últimos 20 segundos.'
    });
  }
  res.json({ ok: true, data: pos });
});

app.get('/api/gps/:deviceId/history', async (req, res) => {
  try {
    const db = await getDb();
    const puntos = await db.collection('historial_gps')
      .find({ id_dispositivo_gps: String(req.params.deviceId).trim() })
      .sort({ fecha_registro: -1 })
      .limit(1000)
      .toArray();
    const data = puntos.reverse().map((punto) => ({
      deviceId: punto.id_dispositivo_gps,
      lat: punto.lat,
      lng: punto.lng,
      speedKmh: punto.velocidad_kmh,
      battery: punto.bateria,
      updatedAt: punto.fecha_registro.toISOString()
    }));
    res.json({ ok: true, count: data.length, data });
  } catch (err) {
    console.error('[MongoDB ERROR - GET /api/gps/:deviceId/history]', err.message);
    res.status(503).json({
      ok: false,
      codigo: 'MONGO_NO_DISPONIBLE',
      mensaje: 'No se pudo cargar el historial GPS en este momento.'
    });
  }
});

app.listen(HTTP_PORT, '0.0.0.0', () => {
  console.log(`API REST lista en http://localhost:${HTTP_PORT}`);
});