import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import express from 'express';
import { isoBase64URL, isoCBOR } from '@simplewebauthn/server/helpers';
import {
  MAX_INTENTOS_PENDIENTE, PENDIENTE_COOKIE, configWebauthn, createDosPasosStore, createPendientes, generarCodigo, normalizarCodigo,
} from '../src/dosPasosService.js';
import { createDosPasosCuentaRouter, createVerificacionRouter } from '../src/dosPasosRouter.js';
import { crearEnviadorTelegram } from '../src/telegramCodigo.js';

const config = { origin: 'https://app.example.test', rpID: 'app.example.test', rpName: 'Prueba' };
const sha256 = (data) => crypto.createHash('sha256').update(data).digest();
const b64 = (bytes) => isoBase64URL.fromBuffer(new Uint8Array(bytes));

// A software passkey: a P-256 key pair that answers like a phone after the fingerprint check.
function crearAutenticador({ origin = config.origin, rpID = config.rpID } = {}) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' });
  const credId = crypto.randomBytes(16);
  let counter = 0;
  const cose = isoCBOR.encode(new Map([[1, 2], [3, -7], [-1, 1],
    [-2, Buffer.from(jwk.x, 'base64url')], [-3, Buffer.from(jwk.y, 'base64url')]]));
  const clientData = (type, challenge) => Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
  const counterBytes = (value) => { const b = Buffer.alloc(4); b.writeUInt32BE(value); return b; };
  return {
    id: b64(credId),
    registro(challenge) {
      const len = Buffer.alloc(2); len.writeUInt16BE(credId.length);
      // User present + user verified + attested credential data.
      const authData = Buffer.concat([sha256(rpID), Buffer.from([0x45]), counterBytes(0), Buffer.alloc(16), len, credId, Buffer.from(cose)]);
      const attestationObject = isoCBOR.encode(new Map([['fmt', 'none'], ['attStmt', new Map()], ['authData', new Uint8Array(authData)]]));
      return {
        id: b64(credId), rawId: b64(credId), type: 'public-key', clientExtensionResults: {},
        response: { clientDataJSON: b64(clientData('webauthn.create', challenge)), attestationObject: b64(attestationObject), transports: ['internal'] },
      };
    },
    firmar(challenge, { verificado = true } = {}) {
      counter += 1;
      const authData = Buffer.concat([sha256(rpID), Buffer.from([verificado ? 0x05 : 0x01]), counterBytes(counter)]);
      const cd = clientData('webauthn.get', challenge);
      const signature = crypto.sign('sha256', Buffer.concat([authData, sha256(cd)]), privateKey);
      return {
        id: b64(credId), rawId: b64(credId), type: 'public-key', clientExtensionResults: {},
        response: { clientDataJSON: b64(cd), authenticatorData: b64(authData), signature: b64(signature) },
      };
    },
  };
}

function storeEnMemoria() {
  const creds = [];
  const codigos = new Map();
  return {
    creds,
    activo: async (userId) => creds.some((c) => c.userId === userId),
    credenciales: async (userId) => creds.filter((c) => c.userId === userId)
      .map(({ id, publicKey, counter, transports }) => ({ id, publicKey, counter, transports })),
    guardar: async (userId, c) => { creds.push({ userId, ...c, publicKey: new Uint8Array(c.publicKey) }); },
    registrarUso: async (_userId, id, counter) => { creds.find((c) => c.id === id).counter = counter; },
    nuevosCodigos: async (userId) => {
      const lista = Array.from({ length: 10 }, generarCodigo);
      codigos.set(userId, new Set(lista.map(normalizarCodigo)));
      return lista;
    },
    usarCodigo: async (userId, valor) => {
      const n = normalizarCodigo(valor);
      return Boolean(n && codigos.get(userId)?.delete(n));
    },
  };
}

async function servidor(t, { obligatorio = false, correoFalla = false, telegram = true, telegramFalla = false } = {}) {
  const reloj = { ahora: Date.now() };
  const correos = [];
  const telegramas = [];
  const store = storeEnMemoria();
  const pendientes = createPendientes();
  const session = { userId: 5, email: 'ana@example.com' };
  const completados = [];
  const fallos = [];
  const avisos = [];
  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', './views');
  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));
  app.use('/verificar', createVerificacionRouter({
    store, pendientes, config,
    esperaMs: () => 0,
    now: () => reloj.ahora,
    enviarCorreo: async (email, datos) => { correos.push([email, datos]); return { sent: !correoFalla }; },
    enviarTelegram: telegram ? async (cifrado, datos) => { telegramas.push([cifrado, datos]); return { sent: !telegramFalla }; } : null,
    completarLogin: async (_req, _res, pendiente, metodo) => { completados.push([pendiente.userId, metodo]); return '/inicio'; },
    registrarFallo: (_req, pendiente, motivo) => fallos.push([pendiente.userId, motivo]),
  }));
  app.use('/cuenta/dos-pasos', (req, _res, next) => { req.session = session; next(); }, createDosPasosCuentaRouter({
    store, config, obligatorio, avisar: (userId, aviso) => avisos.push([userId, aviso.message]),
    confirmarContrasena: async (_req, password) => (password === 'correcta' ? null : 'La contraseña actual no es correcta.'),
  }));
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (path, body, { cookie, origin = base, form = false } = {}) => fetch(base + path, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      Origin: origin,
      'Content-Type': form ? 'application/x-www-form-urlencoded' : 'application/json',
      ...(cookie ? { Cookie: `${PENDIENTE_COOKIE}=${cookie}` } : {}),
    },
    body: form ? new URLSearchParams(body).toString() : JSON.stringify(body || {}),
  });
  const pendiente = ({ telegramCifrado = null } = {}) => pendientes.crear({ userId: 5, email: 'ana@example.com', credentialHash: 'hash', telegramCifrado });
  const pagina = (cookie) => fetch(`${base}/verificar`, { headers: { Cookie: `${PENDIENTE_COOKIE}=${cookie}` } });
  return { store, pendientes, session, completados, fallos, avisos, post, pendiente, pagina, correos, telegramas, reloj };
}

async function registrar(ctx, autenticador, nombre = 'iPhone') {
  const options = await (await ctx.post('/cuenta/dos-pasos/opciones')).json();
  assert.equal(options.authenticatorSelection.userVerification, 'required');
  return ctx.post('/cuenta/dos-pasos', { nombre, respuesta: autenticador.registro(options.challenge) });
}

test('passkeys are tied to the HTTPS domain and never to an IP address', () => {
  assert.deepEqual(configWebauthn({ PUBLIC_BASE_URL: 'https://app.example.mx/ruta', NODE_ENV: 'production' }),
    { origin: 'https://app.example.mx', rpID: 'app.example.mx', rpName: 'CRUDUDAI' });
  assert.equal(configWebauthn({ PUBLIC_BASE_URL: 'https://203.0.113.10', NODE_ENV: 'production' }), null);
  assert.equal(configWebauthn({ PUBLIC_BASE_URL: 'http://app.example.mx', NODE_ENV: 'production' }), null);
  assert.equal(configWebauthn({ NODE_ENV: 'production' }), null);
  assert.equal(configWebauthn({ PUBLIC_BASE_URL: 'https://app.example.mx', WEBAUTHN_RP_ID: 'otro.mx', NODE_ENV: 'production' }), null);
  assert.equal(configWebauthn({ PUBLIC_BASE_URL: 'https://app.example.mx', WEBAUTHN_RP_ID: 'example.mx', NODE_ENV: 'production' }).rpID, 'example.mx');
  assert.equal(configWebauthn({ HTTPS_PORT: '3443' }).origin, 'https://localhost:3443');
});

test('recovery codes read the same with or without dash or capitals, and only valid symbols pass', () => {
  const codigo = generarCodigo();
  assert.match(codigo, /^[A-Z2-9]{5}-[A-Z2-9]{5}$/);
  assert.equal(normalizarCodigo(codigo.toLowerCase().replace('-', ' ')), codigo.replace('-', ''));
  assert.equal(normalizarCodigo('ABCDE-FGHI0'), null);
  assert.equal(normalizarCodigo('ABC'), null);
});

test('the store keeps only code hashes and spends each code once', async () => {
  const calls = [];
  let usado = false;
  const pool = {
    query: async (sql, values) => { calls.push([sql, values]); return [{}]; },
    execute: async (sql, values) => {
      calls.push([sql, values]);
      if (sql.startsWith('UPDATE codigos_recuperacion')) { const r = usado ? 0 : 1; usado = true; return [{ affectedRows: r }]; }
      return [{ affectedRows: 1 }];
    },
  };
  const store = createDosPasosStore(pool);
  const codigos = await store.nuevosCodigos(7);
  assert.equal(codigos.length, 10);
  const guardados = calls.find(([sql]) => sql.startsWith('INSERT INTO codigos_recuperacion'))[1][0];
  assert.ok(guardados.every(([userId, hash]) => userId === 7 && /^[0-9a-f]{64}$/.test(hash)));
  assert.ok(!JSON.stringify(calls).includes(codigos[0].replace('-', '')));
  assert.equal(await store.usarCodigo(7, codigos[0]), true);
  assert.equal(await store.usarCodigo(7, codigos[0]), false);
  assert.equal(await store.usarCodigo(7, 'no es un código'), false);
});

test('before the migration nobody has the second step, but other database errors still fail', async () => {
  const sinTabla = Object.assign(new Error('no table'), { code: 'ER_NO_SUCH_TABLE' });
  assert.equal(await createDosPasosStore({ execute: async () => { throw sinTabla; } }).activo(1), false);
  await assert.rejects(createDosPasosStore({ execute: async () => { throw new Error('caída'); } }).activo(1), /caída/);
});

test('pending sign-ins expire after their time', () => {
  let ahora = 0;
  const pendientes = createPendientes({ ttlMs: 1000, now: () => ahora });
  const token = pendientes.crear({ userId: 1 });
  assert.equal(pendientes.obtener(token).userId, 1);
  ahora = 1001;
  assert.equal(pendientes.obtener(token), null);
  assert.equal(pendientes.obtener(null), null);
});

test('a registered passkey completes the sign-in, and a replayed or unverified answer does not', async (t) => {
  const ctx = await servidor(t);
  const telefono = crearAutenticador();
  const registro = await registrar(ctx, telefono);
  assert.equal(registro.status, 200);
  assert.equal(ctx.store.creds.length, 1);
  assert.equal(ctx.store.creds[0].nombre, 'iPhone');
  assert.equal(ctx.session.flash.codigos.length, 10, 'the first passkey comes with recovery codes');
  assert.equal(ctx.avisos.length, 1);

  const token = ctx.pendiente();
  const options = await (await ctx.post('/verificar/opciones', {}, { cookie: token })).json();
  assert.deepEqual(options.allowCredentials.map(({ id }) => id), [telefono.id]);
  const firmada = telefono.firmar(options.challenge);
  const ok = await ctx.post('/verificar/passkey', { respuesta: firmada }, { cookie: token });
  assert.deepEqual(await ok.json(), { redirect: '/inicio' });
  assert.deepEqual(ctx.completados, [[5, 'Llave de acceso']]);
  assert.equal(ctx.pendientes.obtener(token), null, 'the pending sign-in is used up');

  // The same signed answer cannot open a second sign-in.
  const otro = ctx.pendiente();
  await ctx.post('/verificar/opciones', {}, { cookie: otro });
  const repetida = await ctx.post('/verificar/passkey', { respuesta: firmada }, { cookie: otro });
  assert.equal(repetida.status, 401);

  // Without the fingerprint or PIN check the answer is refused.
  const sinHuella = await ctx.post('/verificar/opciones', {}, { cookie: otro }).then((r) => r.json());
  const rechazada = await ctx.post('/verificar/passkey', { respuesta: telefono.firmar(sinHuella.challenge, { verificado: false }) }, { cookie: otro });
  assert.equal(rechazada.status, 401);
  assert.equal(ctx.completados.length, 1);
  assert.equal(ctx.fallos.length, 2);
});

test('a passkey made for another site is refused', async (t) => {
  const ctx = await servidor(t);
  const options = await (await ctx.post('/cuenta/dos-pasos/opciones')).json();
  const falsa = crearAutenticador({ origin: 'https://phishing.example', rpID: 'phishing.example' });
  const res = await ctx.post('/cuenta/dos-pasos', { nombre: 'x', respuesta: falsa.registro(options.challenge) });
  assert.equal(res.status, 400);
  assert.equal(ctx.store.creds.length, 0);
});

test('recovery codes work once and five wrong tries end the pending sign-in', async (t) => {
  const ctx = await servidor(t);
  await registrar(ctx, crearAutenticador());
  const [codigo] = ctx.session.flash.codigos;

  const token = ctx.pendiente();
  const bueno = await ctx.post('/verificar/codigo', { codigo }, { cookie: token, form: true });
  assert.equal(bueno.status, 303);
  assert.equal(bueno.headers.get('location'), '/inicio');
  assert.deepEqual(ctx.completados, [[5, 'Código de recuperación']]);

  const otro = ctx.pendiente();
  const usado = await ctx.post('/verificar/codigo', { codigo }, { cookie: otro, form: true });
  assert.equal(usado.status, 401);
  for (let i = 1; i < MAX_INTENTOS_PENDIENTE; i += 1) await ctx.post('/verificar/codigo', { codigo: 'AAAAA-AAAAA' }, { cookie: otro, form: true });
  assert.equal(ctx.pendientes.obtener(otro), null);
  assert.equal(ctx.fallos.length, MAX_INTENTOS_PENDIENTE);
  assert.equal(ctx.completados.length, 1);
});

test('the second step refuses other origins and missing pending sign-ins', async (t) => {
  const ctx = await servidor(t);
  const token = ctx.pendiente();
  assert.equal((await ctx.post('/verificar/opciones', {}, { cookie: token, origin: 'https://evil.example' })).status, 403);
  assert.equal((await ctx.post('/verificar/opciones', {}, { cookie: 'inventado' })).status, 401);
  assert.equal((await ctx.post('/verificar/codigo', { codigo: 'x' }, { form: true })).headers.get('location'), '/');
});

test('removing a passkey or replacing the codes asks for the password', async (t) => {
  const ctx = await servidor(t);
  const removidos = [];
  ctx.store.eliminar = async (userId, id) => { removidos.push([userId, id]); return { eliminada: true, quedan: false }; };
  const mal = await ctx.post('/cuenta/dos-pasos/1/eliminar', { currentPassword: 'mala' }, { form: true });
  assert.equal(mal.status, 303);
  assert.match(ctx.session.flash.error, /contraseña actual/);
  assert.deepEqual(removidos, []);
  await ctx.post('/cuenta/dos-pasos/1/eliminar', { currentPassword: 'correcta' }, { form: true });
  assert.deepEqual(removidos, [[5, 1]]);
  assert.match(ctx.session.flash.message, /desactivada/);
});

test('when it is required, registering unlocks the session and the last passkey cannot be removed', async (t) => {
  const ctx = await servidor(t, { obligatorio: true });
  const removidos = [];
  ctx.store.eliminar = async (userId, id) => { removidos.push([userId, id]); return { eliminada: true, quedan: true }; };
  assert.equal(ctx.session.dosPasosActivo, undefined);
  await registrar(ctx, crearAutenticador(), 'Celular');
  assert.equal(ctx.session.dosPasosActivo, true);

  await ctx.post('/cuenta/dos-pasos/1/eliminar', { currentPassword: 'correcta' }, { form: true });
  assert.match(ctx.session.flash.error, /obligatoria/);
  assert.deepEqual(removidos, []);

  await registrar(ctx, crearAutenticador(), 'PC');
  await ctx.post('/cuenta/dos-pasos/1/eliminar', { currentPassword: 'correcta' }, { form: true });
  assert.deepEqual(removidos, [[5, 1]]);
});

test('the e-mail code finishes the sign-in once, and wrong, old or repeated requests do not', async (t) => {
  const ctx = await servidor(t);
  const token = ctx.pendiente();
  const pagina = await ctx.post('/verificar/correo/enviar', {}, { cookie: token, form: true });
  assert.equal(pagina.status, 200);
  const html = await pagina.text();
  assert.ok(html.includes('a**@example.com'));
  assert.ok(!html.includes('ana@example.com'), 'the page does not show the whole address');
  const [[destino, { codigo, minutos }]] = ctx.correos;
  assert.equal(destino, 'ana@example.com');
  assert.match(codigo, /^[0-9]{6}$/);
  assert.equal(minutos, 10);

  // A second code cannot be asked for within a minute.
  assert.equal((await ctx.post('/verificar/correo/enviar', {}, { cookie: token, form: true })).status, 429);
  const otro = codigo === '000000' ? '000001' : '000000';
  assert.equal((await ctx.post('/verificar/correo', { codigo: otro }, { cookie: token, form: true })).status, 401);
  const ok = await ctx.post('/verificar/correo', { codigo }, { cookie: token, form: true });
  assert.equal(ok.status, 303);
  assert.equal(ok.headers.get('location'), '/inicio');
  assert.deepEqual(ctx.completados, [[5, 'Código por correo']]);
  assert.equal(ctx.fallos.length, 1);

  // An expired code is refused.
  const tarde = ctx.pendiente();
  await ctx.post('/verificar/correo/enviar', {}, { cookie: tarde, form: true });
  const vencido = ctx.correos.at(-1)[1].codigo;
  ctx.reloj.ahora += 11 * 60 * 1000;
  assert.equal((await ctx.post('/verificar/correo', { codigo: vencido }, { cookie: tarde, form: true })).status, 401);
  assert.equal(ctx.completados.length, 1);
});

test('at most three e-mail codes per sign-in, and a failed send leaves no code to guess', async (t) => {
  const ctx = await servidor(t);
  const token = ctx.pendiente();
  for (let i = 0; i < 3; i += 1) {
    assert.equal((await ctx.post('/verificar/correo/enviar', {}, { cookie: token, form: true })).status, 200);
    ctx.reloj.ahora += 61 * 1000;
  }
  assert.equal((await ctx.post('/verificar/correo/enviar', {}, { cookie: token, form: true })).status, 429);
  assert.equal(ctx.correos.length, 3);
  // Only the newest code works.
  assert.equal((await ctx.post('/verificar/correo', { codigo: ctx.correos[0][1].codigo }, { cookie: token, form: true })).status,
    ctx.correos[0][1].codigo === ctx.correos[2][1].codigo ? 303 : 401);

  const roto = await servidor(t, { correoFalla: true });
  const sinCorreo = roto.pendiente();
  assert.equal((await roto.post('/verificar/correo/enviar', {}, { cookie: sinCorreo, form: true })).status, 502);
  assert.equal(roto.pendientes.obtener(sinCorreo).codigo.hash, null);
  assert.equal((await roto.post('/verificar/correo', { codigo: roto.correos[0][1].codigo }, { cookie: sinCorreo, form: true })).status, 401);
});

test('the Telegram code is offered only with a linked account and a bot, and finishes the sign-in', async (t) => {
  const ctx = await servidor(t);
  const sinTelegram = ctx.pendiente();
  assert.ok(!(await (await ctx.pagina(sinTelegram)).text()).includes('/verificar/telegram/enviar'));
  assert.equal((await ctx.post('/verificar/telegram/enviar', {}, { cookie: sinTelegram, form: true })).status, 400);
  assert.equal(ctx.telegramas.length, 0);

  const token = ctx.pendiente({ telegramCifrado: 'v1:cifrado-de-prueba' });
  assert.ok((await (await ctx.pagina(token)).text()).includes('/verificar/telegram/enviar'));
  const enviado = await ctx.post('/verificar/telegram/enviar', {}, { cookie: token, form: true });
  assert.equal(enviado.status, 200);
  assert.ok((await enviado.text()).includes('action="/verificar/telegram"'));
  const [[cifrado, { codigo, minutos }]] = ctx.telegramas;
  assert.equal(cifrado, 'v1:cifrado-de-prueba');
  assert.match(codigo, /^[0-9]{6}$/);
  assert.equal(minutos, 10);
  assert.equal(ctx.correos.length, 0);

  // Sends count across channels, and the newest code replaces the other channel's.
  assert.equal((await ctx.post('/verificar/correo/enviar', {}, { cookie: token, form: true })).status, 429);
  const ok = await ctx.post('/verificar/telegram', { codigo }, { cookie: token, form: true });
  assert.equal(ok.status, 303);
  assert.deepEqual(ctx.completados, [[5, 'Código por Telegram']]);

  const sinBot = await servidor(t, { telegram: false });
  const conCuenta = sinBot.pendiente({ telegramCifrado: 'v1:cifrado-de-prueba' });
  assert.ok(!(await (await sinBot.pagina(conCuenta)).text()).includes('/verificar/telegram/enviar'));
  assert.equal((await sinBot.post('/verificar/telegram/enviar', {}, { cookie: conCuenta, form: true })).status, 400);

  const roto = await servidor(t, { telegramFalla: true });
  const fallido = roto.pendiente({ telegramCifrado: 'v1:cifrado-de-prueba' });
  assert.equal((await roto.post('/verificar/telegram/enviar', {}, { cookie: fallido, form: true })).status, 502);
  assert.equal((await roto.post('/verificar/telegram', { codigo: roto.telegramas[0][1].codigo }, { cookie: fallido, form: true })).status, 401);
});

test('the Telegram sender posts to the bot chat without leaking the token', async () => {
  assert.equal(crearEnviadorTelegram({ token: '' }), null);
  const llamadas = [];
  const enviar = crearEnviadorTelegram({
    token: '123:token-de-prueba',
    fetchImpl: async (url, opciones) => { llamadas.push([url, JSON.parse(opciones.body)]); return { ok: true, json: async () => ({ ok: true }) }; },
  });
  assert.deepEqual(await enviar(424242, { codigo: '123456', minutos: 10, ip: '203.0.113.7' }), { sent: true });
  const [[url, cuerpo]] = llamadas;
  assert.equal(url, 'https://api.telegram.org/bot123:token-de-prueba/sendMessage');
  assert.equal(cuerpo.chat_id, '424242');
  assert.ok(cuerpo.text.includes('<code>123456</code>') && cuerpo.text.includes('203.0.113.7'));

  const errores = [];
  const original = console.error;
  console.error = (m) => errores.push(m);
  try {
    const bloqueado = crearEnviadorTelegram({ token: '123:token-de-prueba',
      fetchImpl: async () => ({ ok: false, status: 403, json: async () => ({ ok: false, description: 'Forbidden: bot was blocked by the user' }) }) });
    assert.deepEqual(await bloqueado(1, { codigo: '000000', minutos: 10 }), { sent: false });
    const caido = crearEnviadorTelegram({ token: '123:token-de-prueba', fetchImpl: async () => { throw new TypeError('fetch failed'); } });
    assert.deepEqual(await caido(1, { codigo: '000000', minutos: 10 }), { sent: false });
  } finally {
    console.error = original;
  }
  assert.ok(errores.every((m) => !m.includes('token-de-prueba')));
});
