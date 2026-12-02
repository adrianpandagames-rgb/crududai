import sharp from 'sharp';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { coverageSector, destination } from '../public/js/planeacion-geometry.js';
import { contorno, esCirculo } from '../public/js/triangulacion.js';

const SIZE = 768;
const CACHE = new URL('../data/map-tiles/', import.meta.url);
const pending = new Map();
const WEEK = 7 * 24 * 60 * 60 * 1000;

export function validateAntennaMap(query) {
  const number = (key, fallback) => {
    const value = query[key] ?? fallback;
    if (typeof value !== 'string' || !/^[+-]?\d+(?:\.\d+)?$/.test(value)) throw new Error('Indica latitud, longitud y azimut con punto decimal.');
    return Number(value);
  };
  const lat = number('lat');
  const lng = number('lng');
  const azimuth = query.azimuth === undefined ? null : number('azimuth');
  const radius = number('radius', '500');
  if (!Number.isFinite(lat) || Math.abs(lat) > 85 || !Number.isFinite(lng) || Math.abs(lng) > 180
      || (azimuth !== null && (!Number.isFinite(azimuth) || azimuth < 0 || azimuth > 360))
      || !Number.isFinite(radius) || radius < 1 || radius > 10000) {
    throw new Error('Latitud: -85 a 85; longitud: -180 a 180; azimut: 0 a 360 (360 = todas las direcciones); alcance: 1 a 10000 m.');
  }
  return { lat, lng, azimuth, radius };
}

function project(lat, lng, zoom) {
  const scale = 256 * 2 ** zoom;
  const sin = Math.sin(Math.max(-85.05112878, Math.min(85.05112878, lat)) * Math.PI / 180);
  return [(lng + 180) / 360 * scale, (0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)) * scale];
}

async function loadTile(z, x, y) {
  const key = `${z}-${x}-${y}`;
  if (pending.has(key)) return pending.get(key);
  const job = (async () => {
    const imageFile = new URL(`${key}.png`, CACHE);
    const metadataFile = new URL(`${key}.json`, CACHE);
    try {
      const metadata = JSON.parse(await readFile(metadataFile, 'utf8'));
      if (metadata.expires > Date.now()) return await readFile(imageFile);
    } catch { /* Missing or expired cache: request only a visible tile. */ }
    const response = await fetch(`https://tile.openstreetmap.org/${z}/${x}/${y}.png`, {
      headers: { 'User-Agent': 'CrudUdai-AntennaMap/1.0 (Telegram antenna coverage viewer)' },
      signal: AbortSignal.timeout(12000), redirect: 'error',
    });
    if (!response.ok || !response.headers.get('content-type')?.startsWith('image/png')) throw new Error('Map tiles unavailable');
    const image = Buffer.from(await response.arrayBuffer());
    const info = await sharp(image).metadata();
    if (info.width !== 256 || info.height !== 256) throw new Error('Invalid map tile');
    const maxAge = Number(response.headers.get('cache-control')?.match(/max-age=(\d+)/)?.[1] || 0);
    await mkdir(CACHE, { recursive: true });
    await writeFile(imageFile, image);
    await writeFile(metadataFile, JSON.stringify({ expires: Date.now() + Math.max(WEEK, maxAge * 1000) }));
    return image;
  })();
  pending.set(key, job);
  try { return await job; } finally { pending.delete(key); }
}

// The OSM background of a SIZE×SIZE view centred on a projected point, from the tile cache when it can.
async function mapBackground([cx, cy], zoom, tileLoader) {
  const left = Math.floor(cx - SIZE / 2), top = Math.floor(cy - SIZE / 2);
  const tileLeft = Math.floor(left / 256), tileTop = Math.floor(top / 256);
  const tileRight = Math.floor((left + SIZE - 1) / 256), tileBottom = Math.floor((top + SIZE - 1) / 256);
  const width = (tileRight - tileLeft + 1) * 256;
  const height = (tileBottom - tileTop + 1) * 256;
  const tiles = [];
  const requests = [];
  const count = 2 ** zoom;
  // Request only this viewport, in small batches, with a persistent tile cache.
  for (let y = tileTop; y <= tileBottom; y++) {
    for (let x = tileLeft; x <= tileRight; x++) {
      if (y < 0 || y >= count) continue;
      requests.push({ z: zoom, x: ((x % count) + count) % count, y,
        left: (x - tileLeft) * 256, top: (y - tileTop) * 256 });
    }
  }
  for (let index = 0; index < requests.length; index += 4) {
    const batch = await Promise.all(requests.slice(index, index + 4).map(async (tile) => ({
      input: await tileLoader(tile.z, tile.x, tile.y), left: tile.left, top: tile.top,
    })));
    tiles.push(...batch);
  }
  const background = await sharp({ create: { width, height, channels: 3, background: '#edf1f3' } })
    .composite(tiles).png().toBuffer();
  const cropped = await sharp(background).extract({ left: left - tileLeft * 256, top: top - tileTop * 256, width: SIZE, height: SIZE }).png().toBuffer();
  return { cropped, cx, cy, left, top };
}

// Zoom and centre of the detailed single-antenna map: the entire radius inside a north-up view, at any latitude.
function antennaView({ lat, lng, radius = 500 }) {
  const metresAtZoomZero = 40075016.686 * Math.cos(lat * Math.PI / 180) / 256;
  const zoom = Math.max(0, Math.min(18, Math.floor(Math.log2(metresAtZoomZero * (SIZE / 2 - 60) / radius))));
  const [cx, cy] = project(lat, lng, zoom);
  return { zoom, cx, cy };
}

const antennaShape = ({ lat, lng, azimuth = null, radius = 500 }) => (azimuth === null ? [] : azimuth === 360
  ? Array.from({ length: 120 }, (_, index) => destination(lat, lng, index * 3, radius))
  : coverageSector(lat, lng, azimuth, radius));

// vista: 'ciudad' returns the zoomed-out map that shows where the detailed one falls in the city.
export async function generateAntennaMap({ lat, lng, azimuth = null, radius = 500, vista = null }, { tileLoader = loadTile } = {}) {
  const view = antennaView({ lat, lng, radius });
  if (vista === 'ciudad') {
    return generateCityMap(view, { formas: [antennaShape({ lat, lng, azimuth, radius })], punto: [lat, lng] }, { tileLoader });
  }
  const { zoom } = view;
  const { cropped, cx, cy, left, top } = await mapBackground([view.cx, view.cy], zoom, tileLoader);
  const world = 256 * 2 ** zoom;
  const points = antennaShape({ lat, lng, azimuth, radius });
  const path = points.map(([phi, lambda]) => {
    const [x, y] = project(phi, lambda, zoom);
    const dx = ((x - cx + world / 2) % world + world) % world - world / 2;
    return `${(cx + dx - left).toFixed(2)},${(y - top).toFixed(2)}`;
  }).join(' ');
  const overlay = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${SIZE}">
    ${azimuth === null ? '' : `<polygon points="${path}" fill="#168cff" fill-opacity="0.25" stroke="#087cf0" stroke-width="2"/>`}
    <circle cx="${cx - left}" cy="${cy - top}" r="6" fill="#16456b" stroke="white" stroke-width="2"/>
    <rect x="0" y="740" width="768" height="28" fill="white" fill-opacity="0.9"/>
    <text x="12" y="759" font-family="sans-serif" font-size="13" fill="#253746">© OpenStreetMap contributors · openstreetmap.org/copyright</text>
  </svg>`);
  return sharp(cropped).composite([{ input: overlay }]).png().toBuffer();
}

// Same colours as the Triangulación page, so a map from the bot reads like the web one.
export const TRI_COLORES = ['#1f77b4', '#d62728', '#2ca02c', '#ff7f0e', '#17becf', '#8c564b', '#e377c2', '#7f7f7f', '#bcbd22', '#393b79'];
const TRI_ZONA = '#6e3fc4';

// Every antenna's coverage, the common area and its centre, the azimuth point and the crossings, on one map
// zoomed to fit them all.
function triangulationView(contornos) {
  const puntos = contornos.flat();
  const lats = puntos.map(([lat]) => lat);
  const lngs = puntos.map(([, lng]) => lng);
  const [south, north, west, east] = [Math.min(...lats), Math.max(...lats), Math.min(...lngs), Math.max(...lngs)];
  const margin = 70;
  let zoom = 18;
  while (zoom > 0) {
    const [x1, y1] = project(north, west, zoom);
    const [x2, y2] = project(south, east, zoom);
    if (x2 - x1 <= SIZE - 2 * margin && y2 - y1 <= SIZE - 2 * margin - 28) break;
    zoom -= 1;
  }
  const [x1, y1] = project(north, west, zoom);
  const [x2, y2] = project(south, east, zoom);
  return { zoom, cx: (x1 + x2) / 2, cy: (y1 + y2) / 2 + 14 };
}

export async function generateTriangulationMap(antenas, resultado, { tileLoader = loadTile } = {}) {
  const contornos = antenas.map(contorno);
  const { zoom, cx, cy } = triangulationView(contornos);
  const { cropped, left, top } = await mapBackground([cx, cy], zoom, tileLoader);
  const xy = ([lat, lng]) => {
    const [x, y] = project(lat, lng, zoom);
    return [x - left, y - top];
  };
  const ruta = (lista) => lista.map((p) => xy(p).map((v) => v.toFixed(1)).join(',')).join(' ');
  const capas = [];
  antenas.forEach((a, i) => {
    const color = TRI_COLORES[i % TRI_COLORES.length];
    capas.push(`<polygon points="${ruta(contornos[i])}" fill="${color}" fill-opacity="0.14" stroke="${color}" stroke-width="2"${esCirculo(a) ? ' stroke-dasharray="6 6"' : ''}/>`);
    if (!esCirculo(a)) {
      const [ax, ay] = xy([a.lat, a.lng]);
      const [bx, by] = xy(destination(a.lat, a.lng, a.azimut, a.alcance));
      capas.push(`<line x1="${ax.toFixed(1)}" y1="${ay.toFixed(1)}" x2="${bx.toFixed(1)}" y2="${by.toFixed(1)}" stroke="${color}" stroke-width="2" stroke-dasharray="8 6"/>`);
    }
  });
  if (resultado.zona) {
    capas.push(`<polygon points="${ruta(resultado.zona)}" fill="${TRI_ZONA}" fill-opacity="0.38" stroke="${TRI_ZONA}" stroke-width="3"/>`);
  }
  resultado.cruces.forEach(({ lat, lng }) => {
    const [x, y] = xy([lat, lng]);
    capas.push(`<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="5" fill="#ffd400" stroke="#111" stroke-width="1.5"/>`);
  });
  if (resultado.puntoAzimuts) {
    const [x, y] = xy([resultado.puntoAzimuts.lat, resultado.puntoAzimuts.lng]);
    capas.push(`<rect x="${(x - 7).toFixed(1)}" y="${(y - 7).toFixed(1)}" width="14" height="14" fill="#111" stroke="white" stroke-width="2" transform="rotate(45 ${x.toFixed(1)} ${y.toFixed(1)})"/>`);
  }
  if (resultado.centro) {
    const [x, y] = xy(resultado.centro);
    capas.push(`<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="9" fill="${TRI_ZONA}" stroke="white" stroke-width="2.5"/>`,
      `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="3" fill="white"/>`);
  }
  antenas.forEach((a, i) => {
    const [x, y] = xy([a.lat, a.lng]);
    capas.push(`<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="11" fill="${TRI_COLORES[i % TRI_COLORES.length]}" stroke="white" stroke-width="2"/>`,
      `<text x="${x.toFixed(1)}" y="${(y + 4.5).toFixed(1)}" text-anchor="middle" font-family="sans-serif" font-size="12" font-weight="700" fill="white">${i + 1}</text>`);
  });
  const overlay = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${SIZE}">
    ${capas.join('')}
    <rect x="0" y="740" width="768" height="28" fill="white" fill-opacity="0.9"/>
    <text x="12" y="759" font-family="sans-serif" font-size="13" fill="#253746">© OpenStreetMap contributors · openstreetmap.org/copyright</text>
  </svg>`);
  return sharp(cropped).composite([{ input: overlay }]).png().toBuffer();
}

// The city around a detailed map: a few zoom levels out (at most zoom 12, about 20 km across), the shapes drawn
// small and the detailed view framed in red, so the place can be told at a glance.
export const CITY_ZOOM_OUT = 3;
export const CITY_MAX_ZOOM = 12;
export async function generateCityMap({ zoom, cx, cy }, { formas = [], zona = null, punto = null }, { tileLoader = loadTile } = {}) {
  const cityZoom = Math.max(0, Math.min(CITY_MAX_ZOOM, zoom - CITY_ZOOM_OUT));
  const scale = 2 ** (zoom - cityZoom);
  const centre = [cx / scale, cy / scale];
  const { cropped, left, top } = await mapBackground(centre, cityZoom, tileLoader);
  const xy = ([lat, lng]) => {
    const [x, y] = project(lat, lng, cityZoom);
    return [x - left, y - top];
  };
  const ruta = (lista) => lista.map((p) => xy(p).map((v) => v.toFixed(1)).join(',')).join(' ');
  const capas = formas.filter((forma) => forma.length > 2)
    .map((forma) => `<polygon points="${ruta(forma)}" fill="#087cf0" fill-opacity="0.3" stroke="#087cf0" stroke-width="1.5"/>`);
  if (zona) capas.push(`<polygon points="${ruta(zona)}" fill="${TRI_ZONA}" fill-opacity="0.6" stroke="${TRI_ZONA}" stroke-width="1.5"/>`);
  // The detailed map's frame; when it would be too small to see, a ring marks the place instead.
  const lado = SIZE / scale;
  const [fx, fy] = [centre[0] - left, centre[1] - top];
  capas.push(lado >= 28
    ? `<rect x="${(fx - lado / 2).toFixed(1)}" y="${(fy - lado / 2).toFixed(1)}" width="${lado.toFixed(1)}" height="${lado.toFixed(1)}" fill="none" stroke="#d62728" stroke-width="3"/>`
    : `<circle cx="${fx.toFixed(1)}" cy="${fy.toFixed(1)}" r="22" fill="none" stroke="#d62728" stroke-width="3"/>`);
  if (punto) {
    const [x, y] = xy(punto);
    capas.push(`<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="7" fill="#d62728" stroke="white" stroke-width="2.5"/>`);
  }
  const overlay = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${SIZE}">
    ${capas.join('')}
    <rect x="0" y="740" width="768" height="28" fill="white" fill-opacity="0.9"/>
    <text x="12" y="759" font-family="sans-serif" font-size="13" fill="#253746">© OpenStreetMap contributors · openstreetmap.org/copyright</text>
  </svg>`);
  return sharp(cropped).composite([{ input: overlay }]).png().toBuffer();
}

// Both triangulation maps. Either can fail on its own (no tiles); the other is still sent.
export async function renderTriangulation(antenas, resultado, { tileLoader = loadTile } = {}) {
  const contornos = antenas.map(contorno);
  const view = triangulationView(contornos);
  const punto = resultado.centro || (resultado.puntoAzimuts ? [resultado.puntoAzimuts.lat, resultado.puntoAzimuts.lng] : null);
  // One after the other, so OpenStreetMap never gets more than one map's tile batch at a time.
  const detalle = await generateTriangulationMap(antenas, resultado, { tileLoader }).catch(() => null);
  const ciudad = await generateCityMap(view, { formas: contornos, zona: resultado.zona, punto }, { tileLoader }).catch(() => null);
  return { detalle, ciudad };
}
