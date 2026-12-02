import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import express from 'express';
import { generateAntennaMap, generateTriangulationMap, renderTriangulation } from '../src/antenaMapService.js';
import { createTelegramApiRouter } from '../src/telegramApiRouter.js';
import { resumenTriangulacion, validarTriangulacion } from '../src/triangulacionService.js';
import { destination } from '../public/js/planeacion-geometry.js';
import { telegramTestConfig, withLinkedTelegramUsers } from './support/telegram-auth.js';

// Invented antennas, each 1 km from an invented spot and pointing at it.
const objetivo = [29.08, -110.95];
const antenas = [0, 120, 240].map((rumbo) => {
  const [lat, lng] = destination(...objetivo, rumbo, 1000);
  return { lat, lng, azimut: (rumbo + 180) % 360, alcance: 2000, apertura: 90 };
});

test('the bot input is checked antenna by antenna, and a wide opening becomes a circle', () => {
  assert.deepEqual(validarTriangulacion({ antenas: [{ lat: 29, lng: -110, azimut: 360, alcance: 500, apertura: 90 }, { lat: 29.01, lng: -110, azimut: 10, alcance: 500, apertura: 360 }] }),
    [{ lat: 29, lng: -110, azimut: 0, alcance: 500, apertura: 90 }, { lat: 29.01, lng: -110, azimut: null, alcance: 500, apertura: 90 }]);
  const una = { lat: 29, lng: -110, azimut: null, alcance: 500, apertura: 90 };
  for (const [body, fragmento] of [
    [{}, 'de 2 a 10'], [{ antenas: [una] }, 'de 2 a 10'], [{ antenas: Array(11).fill(una) }, 'de 2 a 10'],
    [{ antenas: [una, { ...una, lat: '29' }] }, 'Antena 2'], [{ antenas: [una, { ...una, azimut: 400 }] }, 'azimut'],
    [{ antenas: [una, { ...una, alcance: 60000 }] }, 'alcance'], [{ antenas: [{ ...una, apertura: 0 }, una] }, 'Antena 1'],
  ]) {
    assert.throws(() => validarTriangulacion(body), (error) => error.message.includes(fragmento), JSON.stringify(body));
  }
});

test('the summary gives the common area, the azimuth point and the distances from each antenna', () => {
  const { resumen } = resumenTriangulacion(antenas);
  assert.equal(resumen.antenas, 3);
  assert.ok(resumen.zona.area > 0);
  assert.equal(resumen.zona.desde.length, 3);
  assert.ok(resumen.zona.desde.every((d) => d.cubre));
  assert.ok(Math.abs(resumen.puntoAzimuts.lat - objetivo[0]) < 0.0001 && Math.abs(resumen.puntoAzimuts.lng - objetivo[1]) < 0.0001);
  assert.ok(resumen.puntoAzimuts.desde.every((d) => Math.abs(d.distancia - 1000) < 5));
  assert.equal(resumen.cruces.length, 3);
  assert.deepEqual(resumen.cruces[0].antenas, [1, 2]);
});

test('the triangulation map draws the common area over the tiles of one view', async () => {
  const tile = await sharp({ create: { width: 256, height: 256, channels: 3, background: '#eeeeee' } }).png().toBuffer();
  const pedidos = [];
  const { resultado } = resumenTriangulacion(antenas);
  const image = await generateTriangulationMap(antenas, resultado, { tileLoader: async (z, x, y) => { pedidos.push([z, x, y]); return tile; } });
  const info = await sharp(image).metadata();
  assert.equal(info.format, 'png');
  assert.equal(info.width, 768);
  assert.ok(pedidos.length <= 16);
  assert.ok(new Set(pedidos.map(([z]) => z)).size === 1);
  const { data, info: raw } = await sharp(image).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const pixel = (x, y) => Array.from(data.subarray((y * raw.width + x) * raw.channels, (y * raw.width + x) * raw.channels + 3));
  assert.deepEqual(pixel(3, 3), [238, 238, 238], 'the corners stay clear: everything fits with a margin');
});

test('the triangulation API needs a linked user, answers the summary with the map, and still answers without it', async (t) => {
  const config = telegramTestConfig('x'.repeat(32));
  let falla = false;
  const app = express();
  const pool = withLinkedTelegramUsers({ query: () => { throw new Error('Unexpected DB query'); } }, config, ['123']);
  app.use('/api/bot', createTelegramApiRouter(pool, config, undefined, undefined, null, null, async (lista, resultado) => {
    if (falla) throw new Error('tiles down');
    assert.equal(lista.length, 3);
    assert.ok(resultado.zona);
    return { detalle: Buffer.from('PNG test'), ciudad: Buffer.from('PNG ciudad') };
  }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${server.address().port}/api/bot/triangulacion`;
  const enviar = (body, userId = '123') => fetch(url, { method: 'POST', body: JSON.stringify(body), headers: {
    Authorization: `Bearer ${config.TELEGRAM_API_TOKEN}`, 'X-Telegram-User-Id': userId, 'Content-Type': 'application/json' } });
  assert.equal((await enviar({ antenas }, '456')).status, 403);
  const malo = await enviar({ antenas: antenas.slice(0, 1) });
  assert.equal(malo.status, 400);
  assert.match((await malo.json()).error, /de 2 a 10/);
  const ok = await (await enviar({ antenas })).json();
  assert.equal(Buffer.from(ok.imagen, 'base64').toString(), 'PNG test');
  assert.equal(Buffer.from(ok.imagenCiudad, 'base64').toString(), 'PNG ciudad');
  assert.ok(ok.zona && ok.puntoAzimuts && ok.cruces.length === 3);
  falla = true;
  const sinMapa = await (await enviar({ antenas })).json();
  assert.equal(sinMapa.imagen, null);
  assert.equal(sinMapa.imagenCiudad, null);
  assert.ok(sinMapa.zona);
});

test('the city map zooms out from the detailed one and still renders when the detail fails', async () => {
  const tile = await sharp({ create: { width: 256, height: 256, channels: 3, background: '#eeeeee' } }).png().toBuffer();
  const zooms = [];
  const { resultado } = resumenTriangulacion(antenas);
  const { detalle, ciudad } = await renderTriangulation(antenas, resultado, { tileLoader: async (z) => { zooms.push(z); return tile; } });
  assert.equal((await sharp(detalle).metadata()).width, 768);
  assert.equal((await sharp(ciudad).metadata()).width, 768);
  const [detalleZoom, ciudadZoom] = [Math.max(...zooms), Math.min(...zooms)];
  assert.equal(ciudadZoom, Math.min(12, detalleZoom - 3), 'three levels out, at most zoom 12');
  // The red frame of the detailed view sits at the centre of the city map.
  const { data, info } = await sharp(ciudad).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const rojos = [];
  for (let i = 0; i < data.length; i += info.channels) if (data[i] > 180 && data[i + 1] < 90 && data[i + 2] < 90) rojos.push(i / info.channels);
  assert.ok(rojos.length > 50);

  let llamadas = 0;
  const parcial = await renderTriangulation(antenas, resultado, { tileLoader: async (z) => {
    llamadas += 1;
    if (z === detalleZoom) throw new Error('tile down');
    return tile;
  } });
  assert.equal(parcial.detalle, null);
  assert.ok(parcial.ciudad);
  assert.ok(llamadas > 0);
});

test('the coverage city view is a zoomed-out map of the same antenna, and other views are refused', async (t) => {
  const tile = await sharp({ create: { width: 256, height: 256, channels: 3, background: '#eeeeee' } }).png().toBuffer();
  const zooms = [];
  const loader = async (z) => { zooms.push(z); return tile; };
  await generateAntennaMap({ lat: 29.0729, lng: -110.9559, azimuth: 50, radius: 500 }, { tileLoader: loader });
  const detalle = zooms[0];
  zooms.length = 0;
  const ciudad = await generateAntennaMap({ lat: 29.0729, lng: -110.9559, azimuth: 50, radius: 500, vista: 'ciudad' }, { tileLoader: loader });
  assert.equal((await sharp(ciudad).metadata()).width, 768);
  assert.ok(zooms.every((z) => z === Math.min(12, detalle - 3)));

  const config = telegramTestConfig('x'.repeat(32));
  const vistas = [];
  const app = express();
  const pool = withLinkedTelegramUsers({ query: () => { throw new Error('Unexpected DB query'); } }, config, ['123']);
  app.use('/api/bot', createTelegramApiRouter(pool, config, async (params) => { vistas.push(params.vista ?? null); return Buffer.from('PNG'); }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}/api/bot/cobertura?lat=29&lng=-110&azimuth=50`;
  const headers = { Authorization: `Bearer ${config.TELEGRAM_API_TOKEN}`, 'X-Telegram-User-Id': '123' };
  assert.equal((await fetch(base, { headers })).status, 200);
  assert.equal((await fetch(`${base}&vista=ciudad`, { headers })).status, 200);
  assert.equal((await fetch(`${base}&vista=pais`, { headers })).status, 400);
  assert.deepEqual(vistas, [null, 'ciudad']);
});
