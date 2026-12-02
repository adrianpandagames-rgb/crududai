import { cubre, distanciaYRumbo, triangular } from '../public/js/triangulacion.js';

export const MIN_ANTENAS = 2;
export const MAX_ANTENAS = 10;
export const MAX_ALCANCE = 50000;

// The antennas sent by the bot: { lat, lng, azimut (number or null), alcance, apertura }. An opening above 180°
// means all around, so the antenna becomes a circle. Throws with a message for the person when one is wrong.
export function validarTriangulacion(body) {
  const lista = body?.antenas;
  if (!Array.isArray(lista) || lista.length < MIN_ANTENAS || lista.length > MAX_ANTENAS) {
    throw new Error(`Envía de ${MIN_ANTENAS} a ${MAX_ANTENAS} antenas.`);
  }
  return lista.map((a, i) => {
    const numero = (valor) => typeof valor === 'number' && Number.isFinite(valor);
    const n = i + 1;
    if (!numero(a?.lat) || !numero(a?.lng) || Math.abs(a.lat) > 85 || Math.abs(a.lng) > 180) {
      throw new Error(`Antena ${n}: latitud de -85 a 85 y longitud de -180 a 180.`);
    }
    if (a.azimut !== null && a.azimut !== undefined && !(numero(a.azimut) && a.azimut >= 0 && a.azimut <= 360)) {
      throw new Error(`Antena ${n}: el azimut va de 0 a 360.`);
    }
    if (!numero(a.alcance) || a.alcance < 1 || a.alcance > MAX_ALCANCE) throw new Error(`Antena ${n}: el alcance va de 1 a ${MAX_ALCANCE} m.`);
    if (!numero(a.apertura) || a.apertura < 1 || a.apertura > 360) throw new Error(`Antena ${n}: la apertura va de 1 a 360°.`);
    const circulo = a.azimut === null || a.azimut === undefined || a.apertura > 180;
    return { lat: a.lat, lng: a.lng, azimut: circulo ? null : a.azimut % 360, alcance: a.alcance, apertura: circulo ? 90 : a.apertura };
  });
}

const redondear = (n) => Math.round(n * 1e6) / 1e6;

// What the bot writes under the map: the estimates, and from each antenna how far the estimate is and whether
// its coverage reaches it.
export function resumenTriangulacion(antenas) {
  const r = triangular(antenas);
  const desde = (lat, lng) => antenas.map((a) => {
    const { distancia, rumbo } = distanciaYRumbo(a.lat, a.lng, lat, lng);
    return { distancia: Math.round(distancia), rumbo: Math.round(rumbo), cubre: cubre(a, lat, lng) };
  });
  return {
    resultado: r,
    resumen: {
      antenas: antenas.length,
      zona: r.centro ? { lat: redondear(r.centro[0]), lng: redondear(r.centro[1]), area: Math.round(r.area), desde: desde(...r.centro) } : null,
      puntoAzimuts: r.puntoAzimuts
        ? { lat: redondear(r.puntoAzimuts.lat), lng: redondear(r.puntoAzimuts.lng), desde: desde(r.puntoAzimuts.lat, r.puntoAzimuts.lng) } : null,
      cruces: r.cruces.map(({ antenas: [i, j], lat, lng }) => ({ antenas: [i + 1, j + 1], lat: redondear(lat), lng: redondear(lng) })),
      traslapes: r.traslapes.map(([i, j]) => [i + 1, j + 1]),
      sinTraslape: r.sinTraslape.map((i) => i + 1),
    },
  };
}
