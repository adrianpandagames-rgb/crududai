// Antenna triangulation, without the page: pure functions shared by the browser and the tests.
// Each antenna covers a sector (its opening centred on the azimuth, up to its reach) or, without azimuth, a
// circle. The likely area is where every coverage overlaps; the azimuth lines that cross give a second estimate.
// The overlap is computed on a flat plane around the antennas, accurate to a few metres over tens of kilometres.
import { destination } from './planeacion-geometry.js?v=7';

const EARTH = 6371008.8;
const RAD = Math.PI / 180;
export const MAX_APERTURA_SECTOR = 180;

// Shapes with an opening above 180° are not convex; they are treated as the full circle.
export function esCirculo(antena) {
  return !Number.isFinite(antena.azimut) || !(antena.apertura > 0) || antena.apertura > MAX_APERTURA_SECTOR;
}

// The coverage outline in [lat, lng], drawn with the same geodesic steps as Planeación geográfica.
export function contorno(antena) {
  const { lat, lng, alcance } = antena;
  if (esCirculo(antena)) {
    return Array.from({ length: 72 }, (_, i) => destination(lat, lng, i * 5, alcance));
  }
  const pasos = Math.max(Math.ceil(antena.apertura / 3), 2);
  const inicio = antena.azimut - antena.apertura / 2;
  const puntos = [[lat, lng]];
  for (let i = 0; i <= pasos; i += 1) puntos.push(destination(lat, lng, inicio + (antena.apertura * i) / pasos, alcance));
  return puntos;
}

export function crearPlano(antenas) {
  const lat0 = antenas.reduce((s, a) => s + a.lat, 0) / antenas.length;
  const lng0 = antenas.reduce((s, a) => s + a.lng, 0) / antenas.length;
  const kx = EARTH * RAD * Math.cos(lat0 * RAD);
  const ky = EARTH * RAD;
  return {
    aPlano: ([lat, lng]) => [(lng - lng0) * kx, (lat - lat0) * ky],
    aMapa: ([x, y]) => [lat0 + y / ky, lng0 + x / kx],
  };
}

const areaFirmada = (poly) => poly.reduce((s, [x1, y1], i) => {
  const [x2, y2] = poly[(i + 1) % poly.length];
  return s + x1 * y2 - x2 * y1;
}, 0) / 2;
const antihorario = (poly) => (areaFirmada(poly) < 0 ? [...poly].reverse() : poly);

// Sutherland–Hodgman: both polygons convex and counter-clockwise.
export function recortar(sujeto, recorte) {
  let salida = sujeto;
  for (let i = 0; i < recorte.length && salida.length; i += 1) {
    const [ax, ay] = recorte[i];
    const [bx, by] = recorte[(i + 1) % recorte.length];
    const dentro = ([x, y]) => (bx - ax) * (y - ay) - (by - ay) * (x - ax) >= -1e-9;
    const cruce = ([px, py], [qx, qy]) => {
      const d1 = (bx - ax) * (py - ay) - (by - ay) * (px - ax);
      const d2 = (bx - ax) * (qy - ay) - (by - ay) * (qx - ax);
      const t = d1 / (d1 - d2);
      return [px + (qx - px) * t, py + (qy - py) * t];
    };
    const entrada = salida;
    salida = [];
    entrada.forEach((actual, j) => {
      const previo = entrada[(j + entrada.length - 1) % entrada.length];
      if (dentro(actual)) {
        if (!dentro(previo)) salida.push(cruce(previo, actual));
        salida.push(actual);
      } else if (dentro(previo)) {
        salida.push(cruce(previo, actual));
      }
    });
  }
  return salida;
}

function centroide(poly) {
  const a = areaFirmada(poly);
  if (Math.abs(a) < 1e-6) {
    return [poly.reduce((s, p) => s + p[0], 0) / poly.length, poly.reduce((s, p) => s + p[1], 0) / poly.length];
  }
  let cx = 0;
  let cy = 0;
  poly.forEach(([x1, y1], i) => {
    const [x2, y2] = poly[(i + 1) % poly.length];
    const f = x1 * y2 - x2 * y1;
    cx += (x1 + x2) * f;
    cy += (y1 + y2) * f;
  });
  return [cx / (6 * a), cy / (6 * a)];
}

// Distance in metres and bearing in degrees (0 = north, clockwise) from one point to another.
export function distanciaYRumbo(lat1, lng1, lat2, lng2) {
  const p1 = lat1 * RAD;
  const p2 = lat2 * RAD;
  const dp = p2 - p1;
  const dl = (lng2 - lng1) * RAD;
  const h = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  const distancia = 2 * EARTH * Math.asin(Math.min(1, Math.sqrt(h)));
  const y = Math.sin(dl) * Math.cos(p2);
  const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
  return { distancia, rumbo: ((Math.atan2(y, x) / RAD) + 360) % 360 };
}

// Whether a point falls inside an antenna's coverage, with half a metre and a tenth of a degree of slack.
export function cubre(antena, lat, lng) {
  const { distancia, rumbo } = distanciaYRumbo(antena.lat, antena.lng, lat, lng);
  if (distancia > antena.alcance + 0.5) return false;
  if (esCirculo(antena) || distancia < 0.5) return true;
  const diferencia = Math.abs(((rumbo - antena.azimut + 540) % 360) - 180);
  return diferencia <= antena.apertura / 2 + 0.1;
}

// Crossing of two azimuth lines, each from its antenna up to its reach. Null when they are parallel or meet
// behind an antenna or beyond a reach.
function cruceDeAzimuts(a, b, plano) {
  const [ax, ay] = plano.aPlano([a.lat, a.lng]);
  const [bx, by] = plano.aPlano([b.lat, b.lng]);
  const da = [Math.sin(a.azimut * RAD), Math.cos(a.azimut * RAD)];
  const db = [Math.sin(b.azimut * RAD), Math.cos(b.azimut * RAD)];
  const det = da[0] * -db[1] + db[0] * da[1];
  if (Math.abs(det) < 1e-9) return null;
  const rx = bx - ax;
  const ry = by - ay;
  const t = (rx * -db[1] + db[0] * ry) / det;
  const s = (da[0] * ry - da[1] * rx) / det;
  if (t < 0 || s < 0 || t > a.alcance || s > b.alcance) return null;
  return plano.aMapa([ax + da[0] * t, ay + da[1] * t]);
}

// The point closest to every azimuth line at once (least squares). Needs two lines that are not parallel.
function puntoDeAzimuts(conAzimut, plano) {
  let sxx = 0; let sxy = 0; let syy = 0; let bx = 0; let by = 0;
  conAzimut.forEach((a) => {
    const [px, py] = plano.aPlano([a.lat, a.lng]);
    const dx = Math.sin(a.azimut * RAD);
    const dy = Math.cos(a.azimut * RAD);
    const m = [1 - dx * dx, -dx * dy, 1 - dy * dy];
    sxx += m[0]; sxy += m[1]; syy += m[2];
    bx += m[0] * px + m[1] * py;
    by += m[1] * px + m[2] * py;
  });
  const det = sxx * syy - sxy * sxy;
  if (Math.abs(det) < 1e-6) return null;
  return plano.aMapa([(syy * bx - sxy * by) / det, (sxx * by - sxy * bx) / det]);
}

// antenas: [{ lat, lng, azimut (number or null), alcance (m), apertura (°) }].
export function triangular(antenas) {
  const validas = antenas.filter((a) => Number.isFinite(a.lat) && Number.isFinite(a.lng) && a.alcance > 0);
  const resultado = { zona: null, area: 0, centro: null, cruces: [], puntoAzimuts: null, traslapes: [], sinTraslape: [] };
  if (!validas.length) return resultado;
  const plano = crearPlano(validas);
  const formas = validas.map((a) => antihorario(contorno(a).map(plano.aPlano)));

  let zona = formas[0];
  for (let i = 1; i < formas.length && zona.length; i += 1) zona = recortar(zona, formas[i]);
  if (validas.length > 1 && zona.length >= 3) {
    resultado.zona = zona.map(plano.aMapa);
    resultado.area = Math.abs(areaFirmada(zona));
    resultado.centro = plano.aMapa(centroide(zona));
  }

  // Which pairs overlap, to tell which antenna leaves the others out when there is no common area.
  for (let i = 0; i < formas.length; i += 1) {
    for (let j = i + 1; j < formas.length; j += 1) {
      const comun = recortar(formas[i], formas[j]);
      if (comun.length >= 3 && Math.abs(areaFirmada(comun)) > 1) resultado.traslapes.push([i, j]);
    }
  }
  if (validas.length > 1) {
    resultado.sinTraslape = validas.map((_, i) => i).filter((i) => !resultado.traslapes.some((par) => par.includes(i)));
  }

  const conAzimut = validas.map((a, i) => ({ ...a, indice: i })).filter((a) => !esCirculo(a));
  for (let i = 0; i < conAzimut.length; i += 1) {
    for (let j = i + 1; j < conAzimut.length; j += 1) {
      const punto = cruceDeAzimuts(conAzimut[i], conAzimut[j], plano);
      if (punto) resultado.cruces.push({ antenas: [conAzimut[i].indice, conAzimut[j].indice], lat: punto[0], lng: punto[1] });
    }
  }
  if (conAzimut.length >= 2) {
    const punto = puntoDeAzimuts(conAzimut, plano);
    if (punto) resultado.puntoAzimuts = { lat: punto[0], lng: punto[1] };
  }
  return resultado;
}

// One antenna per line: "lat, lng[, azimut[, alcance[, apertura]]]", separated by commas, semicolons or tabs.
export function leerLista(texto, { alcance = 1000, apertura = 90 } = {}) {
  const antenas = [];
  const errores = [];
  String(texto).split(/\r?\n/).forEach((linea, i) => {
    if (!linea.trim()) return;
    const partes = linea.trim().split(/[\s,;]+/);
    const [lat, lng, azimut, alc, ap] = partes.map((p) => (p === '-' ? NaN : Number(p)));
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
      errores.push(`Línea ${i + 1}: coordenada inválida.`);
      return;
    }
    if (Number.isFinite(azimut) && (azimut < 0 || azimut > 360)) {
      errores.push(`Línea ${i + 1}: el azimut va de 0 a 360.`);
      return;
    }
    antenas.push({
      lat, lng, azimut: Number.isFinite(azimut) ? azimut % 360 : null,
      alcance: Number.isFinite(alc) && alc > 0 ? alc : alcance,
      apertura: Number.isFinite(ap) && ap > 0 && ap <= 360 ? ap : apertura,
    });
  });
  return { antenas, errores };
}
