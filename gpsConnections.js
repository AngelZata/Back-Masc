const conexionesGPS = new Map();

function registrarConexionGPS(deviceId, socket) {
  const id = String(deviceId || '').trim();
  if (!id) return;

  const conexionAnterior = conexionesGPS.get(id);
  if (conexionAnterior && conexionAnterior !== socket && !conexionAnterior.destroyed) {
    conexionAnterior.destroy();
  }
  conexionesGPS.set(id, socket);
}

function quitarConexionGPS(deviceId, socket) {
  const id = String(deviceId || '').trim();
  if (id && conexionesGPS.get(id) === socket) {
    conexionesGPS.delete(id);
  }
}

function obtenerConexionGPS(deviceId) {
  return conexionesGPS.get(String(deviceId || '').trim()) || null;
}

module.exports = { registrarConexionGPS, quitarConexionGPS, obtenerConexionGPS };
