import test from 'node:test';
import assert from 'node:assert/strict';
import ejs from 'ejs';
import { destination } from '../public/js/planeacion-geometry.js';
import { cubre, distanciaYRumbo, esCirculo, leerLista, triangular } from '../public/js/triangulacion.js';

// An invented spot and three antennas around it, each pointing at it from about 1 km away.
const objetivo = [29.08, -110.95];
const desde = (rumbo, distancia = 1000) => destination(objetivo[0], objetivo[1], rumbo, distancia);
const antenaHacia = (rumboDesdeObjetivo, extra = {}) => {
  const [lat, lng] = desde(rumboDesdeObjetivo);
  return { lat, lng, azimut: (rumboDesdeObjetivo + 180) % 360, alcance: 2000, apertura: 90, ...extra };
};

test('three sectors pointing at a spot overlap around it, and their azimuths cross on it', () => {
  const antenas = [antenaHacia(0), antenaHacia(120), antenaHacia(240)];
  const r = triangular(antenas);
  assert.ok(r.zona && r.zona.length >= 3);
  assert.ok(r.area > 0);
  assert.ok(antenas.every((a) => cubre(a, ...r.centro)), 'every antenna reaches the centre of the common area');
  assert.ok(distanciaYRumbo(...r.centro, ...objetivo).distancia < 400);
  assert.equal(r.cruces.length, 3);
  r.cruces.forEach(({ lat, lng }) => assert.ok(distanciaYRumbo(lat, lng, ...objetivo).distancia < 5));
  assert.ok(distanciaYRumbo(r.puntoAzimuts.lat, r.puntoAzimuts.lng, ...objetivo).distancia < 5);
  assert.deepEqual(r.sinTraslape, []);
});

test('an antenna pointing away leaves no common area and is named', () => {
  // 4 km away and pointing further away, beyond everyone's reach.
  const [lat, lng] = desde(240, 4000);
  const lejos = { lat, lng, azimut: 240, alcance: 1000, apertura: 90 };
  const r = triangular([antenaHacia(0), antenaHacia(120), lejos]);
  assert.equal(r.zona, null);
  assert.deepEqual(r.traslapes, [[0, 1]]);
  assert.deepEqual(r.sinTraslape, [2]);
  // Its azimuth line points away, so it crosses nobody's.
  assert.ok(r.cruces.every(({ antenas }) => !antenas.includes(2)));
});

test('without azimuth an antenna covers a circle and still narrows the area', () => {
  const circulo = { ...antenaHacia(120), azimut: null };
  assert.ok(esCirculo(circulo));
  assert.ok(esCirculo({ ...antenaHacia(0), apertura: 360 }));
  const conCirculo = triangular([antenaHacia(0), circulo]);
  const soloUno = triangular([antenaHacia(0), { ...circulo, alcance: 50000 }]);
  assert.ok(conCirculo.zona && conCirculo.area < soloUno.area);
  assert.equal(conCirculo.puntoAzimuts, null, 'one azimuth line is not enough for a point');
});

test('the coverage test respects reach and opening', () => {
  const a = { lat: 29, lng: -111, azimut: 90, alcance: 1000, apertura: 60 };
  assert.ok(cubre(a, ...destination(29, -111, 110, 900)));
  assert.ok(!cubre(a, ...destination(29, -111, 130, 900)), 'outside the opening');
  assert.ok(!cubre(a, ...destination(29, -111, 90, 1100)), 'beyond the reach');
  // Openings that cross north wrap around.
  assert.ok(cubre({ ...a, azimut: 350 }, ...destination(29, -111, 10, 500)));
});

test('a pasted list reads one antenna per line and reports bad lines', () => {
  const { antenas, errores } = leerLista('29.07, -110.95, 0, 2000, 90\n\n29.08;-110.96;-;1500\n29.09\t-110.94\n95, 10\n29, -110, 400', { alcance: 700, apertura: 65 });
  assert.equal(antenas.length, 3);
  assert.deepEqual(antenas[0], { lat: 29.07, lng: -110.95, azimut: 0, alcance: 2000, apertura: 90 });
  assert.deepEqual(antenas[1], { lat: 29.08, lng: -110.96, azimut: null, alcance: 1500, apertura: 65 });
  assert.deepEqual(antenas[2], { lat: 29.09, lng: -110.94, azimut: null, alcance: 700, apertura: 65 });
  assert.equal(errores.length, 2);
});

test('the page renders', async () => {
  const html = await ejs.renderFile('views/pages/triangulacion.ejs', { currentPath: '/triangulacion', currentUser: { role: 'user' } });
  assert.ok(html.includes('id="triForm"') && html.includes('triangulacion-pagina.js'));
});
