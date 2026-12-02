import "dotenv/config";
import { notifyUser } from './src/userNotifications.js';
import { restartTelegramBot } from './src/telegramBotRestart.js';
import crypto from 'crypto';
import fs from 'fs';
import https from 'https';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'node:url';
import selfsigned from 'selfsigned';
import mysql from 'mysql2/promise';
import express from "express";
import swaggerJsdoc from 'swagger-jsdoc';
import swaggerUi from 'swagger-ui-express';
import router from "./src/router.js"; // Importa el enrutador
import pool from "./src/db.js";
import { buildAuditFilters, auditActionLabels, auditFilterQuery, auditOrigins, auditResults } from './src/auditFilters.js';
import { auditResources } from './src/auditActions.js';
import { consultarAuditoria, exportarAuditoriaCsv, AUDIT_EXPORT_LIMIT } from './src/auditService.js';
import { buildSessionCookieOptions, isSessionExpired, SESSION_TIMEOUT_MS } from './src/sessionUtils.js';
import { startImeiMetadataDailyJob } from './src/imeiMetadataService.js';
import { hashPassword, verifyPassword } from './src/passwordUtils.js';
import { sanitizeAuditData } from './src/auditDetails.js';
import { auditActivity } from './src/auditMiddleware.js';
import { MAX_CAMBIOS, MAX_REGISTRO } from './src/auditCambios.js';
import { requireSameOrigin } from './src/requestSecurity.js';
import { createTelegramApiRouter } from './src/telegramApiRouter.js';
import { decryptTelegramId, encryptTelegramId, telegramIdHash } from './src/telegramIdCrypto.js';
import { createPlaneacionRouter } from './src/planeacionRouter.js';
import { createCoincidenciasRouter } from './src/coincidenciasRouter.js';
import { createRedTelefonicaRouter } from './src/redTelefonicaRouter.js';
import { createMaigretRouter, createMaigretSearches } from './src/maigretRouter.js';
import { createSpiderfootRouter, createSpiderfootSearches } from './src/spiderfootRouter.js';
import { createImagenesRouter, createPublicImageRouter } from './src/imagenesRouter.js';
import { createPdfUnlockRouter } from './src/pdfUnlockRouter.js';
import { createNombresRouter } from './src/nombresRouter.js';
import { createPerfilesRouter } from './src/perfilesRouter.js';
import { createFichaRouter } from './src/fichaRouter.js';
import { createTareasRouter } from './src/tareasRouter.js';
import { createCuentaRouter } from './src/cuentaRouter.js';
import { createCuentaStore, inicioPorDefecto, paginaDeInicio } from './src/cuentaService.js';
import { createNotificacionesStore } from './src/notificacionesService.js';
import { obtenerMedidores } from './src/medidoresService.js';
import { resetGoogleGeocodingQuota } from './src/googleGeocodingQuota.js';
import {
  ensureUserPuesto, listarUsuarios, puestoLabels, roleDescriptions, roleLabels, userPuestos, userRoleOf, userRoles,
} from './src/usuariosService.js';
import { createLoginRateLimiter, LOGIN_WINDOW_MS } from './src/loginRateLimit.js';
import { forwardAsyncErrors, handleErrors } from './src/errorHandling.js';
import {
  PENDIENTE_COOKIE, PENDIENTE_MS, configWebauthn, createDosPasosStore, createPendientes, opcionesCookiePendiente,
} from './src/dosPasosService.js';
import { createDosPasosCuentaRouter, createVerificacionRouter } from './src/dosPasosRouter.js';
import { crearEnviadorTelegram } from './src/telegramCodigo.js';


const app = forwardAsyncErrors(express());
// Trust only hosting proxies that replace forwarded headers.
if (process.env.TRUST_PROXY) {
  app.set('trust proxy', process.env.TRUST_PROXY.split(',').map(value => value.trim()).filter(Boolean));
}

const swaggerOptions = {
  definition: {
    openapi: '3.0.0',
    info: {
      title: 'CRUDUDAI API',
      version: '1.0.0',
      description: 'API documentation for CRUDUDAI',
    },
    servers: [
      { url: '/' },
    ],
  },
  apis: ['./app.js', './src/*Routes.js'],
};

const swaggerSpec = swaggerJsdoc(swaggerOptions);

app.use((req, res, next) => {
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
});
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb', parameterLimit: 50000 }));
app.use("/public", express.static(fileURLToPath(new URL('./public/', import.meta.url))));

const sessions = new Map();
const MUTATION_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const loginRateLimiter = createLoginRateLimiter();
// The longest valid e-mail address (RFC 5321).
const MAX_EMAIL_LENGTH = 254;
setInterval(() => loginRateLimiter.prune(), LOGIN_WINDOW_MS).unref();

// registro names the record the action touched; cambios holds its values before and after, as plain text.
const writeAuditLog = ({ userId = null, userEmail = '', action, requestPath, statusCode, ipAddress, registro = null, cambios = null, details = null }) => {
  pool.execute(
    `INSERT INTO audit_logs (user_id, user_email, method, request_path, status_code, registro, cambios, ip_address, details)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [userId, userEmail, action, requestPath, statusCode, registro ? String(registro).slice(0, MAX_REGISTRO) : null,
      cambios ? String(cambios).slice(0, MAX_CAMBIOS) : null, ipAddress, details === null ? null : JSON.stringify(sanitizeAuditData(details))],
  ).catch((error) => console.error('Unable to write audit log:', error.message));
};

app.locals.writeAuditLog = writeAuditLog;

const getAuthToken = (req) => {
  const cookieHeader = req.headers.cookie || '';
  const cookiePairs = cookieHeader.split(';').map((part) => part.trim());
  const authCookie = cookiePairs.find((cookie) => cookie.startsWith('auth='));
  return authCookie ? authCookie.slice('auth='.length) : null;
};

// The audit middleware reads an edited record before the route runs, only for a signed-in user.
app.locals.auditPool = pool;
app.locals.auditSession = (req) => {
  const session = sessions.get(getAuthToken(req));
  return session && !session.revoked ? { userId: session.userId } : null;
};

const cuentas = createCuentaStore(pool);
const notificaciones = createNotificacionesStore(pool);
const dosPasos = createDosPasosStore(pool);
const enviarCodigoTelegram = crearEnviadorTelegram();
const loginsPendientes = createPendientes();
setInterval(() => loginsPendientes.podar(), PENDIENTE_MS).unref();
const webauthn = configWebauthn(process.env);
if (!webauthn) console.warn('Verificación en dos pasos: configura PUBLIC_BASE_URL (o WEBAUTHN_ORIGIN) con el dominio HTTPS para permitir llaves de acceso.');
// Everyone must have a passkey: whoever signs in without one registers it before using anything else.
// DOS_PASOS_OBLIGATORIO=0 turns that off in an emergency. Without a domain nobody could register one, so it
// cannot be required then (requiring it would lock everyone out).
const dosPasosObligatorio = Boolean(webauthn) && process.env.DOS_PASOS_OBLIGATORIO !== '0';
if (process.env.DOS_PASOS_OBLIGATORIO !== '0' && !webauthn) console.warn('Verificación en dos pasos NO es obligatoria: falta el dominio.');
const ACTIVAR_DOS_PASOS = '/activar-dos-pasos';
// The only pages open to a session that still has to register its passkey.
const rutasParaActivar = new Set([ACTIVAR_DOS_PASOS, '/cuenta/dos-pasos', '/cuenta/dos-pasos/opciones']);

// Every notice (tasks, processed Ruta files, password changes) is kept in the person's notification list,
// which survives restarts; the toast is only the moment it arrives. Toasts queue up, so two in a row are
// both shown; the newest 20 are kept for someone who is away.
const pendingToasts = new Map();
const MAX_PENDING_TOASTS = 20;
const notificar = (userId, toast) => {
  const queue = pendingToasts.get(Number(userId)) || [];
  queue.push(toast);
  pendingToasts.set(Number(userId), queue.slice(-MAX_PENDING_TOASTS));
  notificaciones.crear(Number(userId), { titulo: toast.title, mensaje: toast.message, url: toast.url })
    .catch((error) => console.error('No se pudo guardar la notificación:', error.message));
};
app.locals.notificar = notificar;

// Someone who turned toasts off still finds every notice in their list.
const consumePendingRouteToast = (session) => {
  const queue = pendingToasts.get(Number(session?.userId));
  if (!queue) return null;
  if (queue.length <= 1) pendingToasts.delete(Number(session.userId));
  const toast = queue.shift();
  return session.preferencias?.avisos === false ? null : toast;
};

// A removed session is also marked, so a request already in flight with it cannot carry on as if it were valid.
const endSession = (token) => {
  const session = sessions.get(token);
  if (session) session.revoked = true;
  sessions.delete(token);
};

const revokeUserSessions = (userId) => {
  for (const [token, session] of sessions.entries()) {
    if (session.userId === userId) endSession(token);
  }
};

app.use((req, res, next) => {
  if (MUTATION_METHODS.has(req.method) && getAuthToken(req)) return requireSameOrigin(req, res, next);
  return next();
});

app.use(auditActivity);
// The header highlights the section being viewed. Taken here, before any router strips its prefix.
app.use((req, res, next) => {
  res.locals.currentPath = req.path;
  next();
});

const requireAuth = async (req, res, next) => {
  const token = getAuthToken(req);
  if (!token || !sessions.has(token)) {
    return res.redirect('/');
  }

  const session = sessions.get(token);
  const now = Date.now();
  if (isSessionExpired(session, now)) {
    sessions.delete(token);
    writeAuditLog({ userId: session.userId, userEmail: session.email, action: 'LOGOUT', requestPath: '/logout', statusCode: 302,
      ipAddress: req.ip, details: { motivo: 'Sesión expirada' } });
    res.clearCookie('auth', buildSessionCookieOptions());
    return res.redirect('/');
  }

  try {
    const [rows] = await pool.execute('SELECT password, is_active, is_admin, role, must_change_password FROM users WHERE id = ?', [session.userId]);
    if (rows.length !== 1 || Number(rows[0].is_active) !== 1 || session.credentialHash !== rows[0].password || sessions.get(token) !== session) {
      sessions.delete(token);
      res.clearCookie('auth', buildSessionCookieOptions());
      return res.redirect('/');
    }

    session.lastActivity = now;
    session.isAdmin = Number(rows[0].is_admin) === 1 || rows[0].role === 'admin';
    session.role = session.isAdmin ? 'admin' : (rows[0].role || 'usuario');
    session.mustChangePassword = Number(rows[0].must_change_password) === 1;
    // A failure here only costs the name, photo and counter on this page; it must not lock everyone out.
    const [cuenta, noLeidas] = await Promise.all([
      cuentas.get(session.userId, session.role).catch(() => ({ nombre: '', fotoVersion: '', preferencias: session.preferencias || {} })),
      notificaciones.noLeidas(session.userId).catch(() => 0),
    ]);
    session.preferencias = cuenta.preferencias;
    // A logout, password change or admin revocation may have removed this session while the queries above ran.
    // The session object is updated in place, so it is never put back in the map: a removed one stays removed.
    if (session.revoked || sessions.get(token) !== session) {
      res.clearCookie('auth', buildSessionCookieOptions());
      return res.redirect('/');
    }
    req.session = session;
    res.locals.currentUser = {
      id: session.userId,
      email: session.email,
      isAdmin: session.isAdmin === true,
      role: session.role,
      canEditRecords: session.isAdmin === true || session.role === 'semiadmin',
      nombre: cuenta.nombre,
      fotoVersion: cuenta.fotoVersion,
      tema: cuenta.preferencias.tema,
      noLeidas,
    };

    const pendingToast = consumePendingRouteToast(session);
    if (pendingToast) {
      res.locals.toastMessage = pendingToast.message;
      res.locals.toastFileId = pendingToast.fileId;
      res.locals.toastTitle = pendingToast.title;
      res.locals.toastUrl = pendingToast.url;
    }
    const requestPath = req.originalUrl.split('?')[0];
    if (session.mustChangePassword && requestPath !== '/cambiar-contrasena') {
      return res.redirect('/cambiar-contrasena');
    }
    if (!session.mustChangePassword && dosPasosObligatorio && !session.dosPasosActivo && !rutasParaActivar.has(requestPath)) {
      return res.redirect(ACTIVAR_DOS_PASOS);
    }
    next();
  } catch (error) {
    next(error);
  }
};

const requireAdmin = async (req, res, next) => {
  requireAuth(req, res, async () => {
    try {
      const [rows] = await pool.execute('SELECT is_admin, role FROM users WHERE id = ?', [req.session.userId]);
      const isAdmin = rows.length === 1 && (Number(rows[0].is_admin) === 1 || rows[0].role === 'admin');
      req.session.isAdmin = isAdmin;

      if (!isAdmin) {
        return res.status(403).redirect(paginaDeInicio(req.session));
      }

      res.locals.currentUser.isAdmin = true;
      next();
    } catch (error) {
      next(error);
    }
  });
};

// The API documentation lists every route, so only administrators may read it.
app.use('/api-docs', requireAdmin, swaggerUi.serve, swaggerUi.setup(swaggerSpec));

const requireNonUecs = (req, res, next) => {
  if (req.session.role === 'uecs') {
    return res.status(403).redirect(paginaDeInicio(req.session));
  }
  return next();
};

app.use(['/metricas', '/Crud', '/imei', '/lineas', '/ubicaciones', '/api/ubicaciones', '/estudiantes', '/georeferenciacion', '/ruta', '/limpieza', '/inicio', '/telefono', '/api/telefono', '/api/localidades', '/cambiar-contrasena'], requireAuth);
app.use('/metricas', requireNonUecs);
// UECS looks up lines and IMEI through the line file (/ficha), not the Líneas and IMEI modules.
app.use(['/Crud', '/imei', '/lineas', '/estudiantes'], requireNonUecs);
// The web tabs and the Telegram bot share one Maigret queue and one SpiderFoot queue.
const maigretSearches = createMaigretSearches(pool);
const spiderfootSearches = createSpiderfootSearches(pool);
app.use('/api/bot', createTelegramApiRouter(pool, process.env, undefined, undefined, maigretSearches, spiderfootSearches));
app.use('/planeacion-geografica', requireAuth, createPlaneacionRouter(pool));
// Antenna triangulation is worked out in the browser; the server only serves the page.
app.get('/triangulacion', requireAuth, (req, res) => {
  // OSM tiles need a Referer; cross-origin requests send only the site origin.
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.render('pages/triangulacion');
});
app.use('/coincidencias', requireAuth, createCoincidenciasRouter(pool));
app.use('/maigret', requireAuth, createMaigretRouter(pool, { searches: maigretSearches }));
app.use('/spiderfoot', requireAuth, createSpiderfootRouter(pool, { searches: spiderfootSearches }));
app.use('/imagenes', requireAuth, createImagenesRouter(pool));
app.use('/desbloqueo-pdf', requireAuth, createPdfUnlockRouter());
app.use('/nombres', requireAuth, createNombresRouter(pool, { maigretSearches }));
app.use('/perfiles', requireAuth, createPerfilesRouter(pool));
app.use('/ficha', requireAuth, createFichaRouter(pool));
app.use('/tareas', requireAuth, requireNonUecs, createTareasRouter(pool, { avisar: notificar }));
// Reverse image search engines download the image without a session, through an expiring token.
app.use('/imagen-publica', createPublicImageRouter(pool));





//Establece el motor de plantillas
app.set("view engine", "ejs");
app.set("views", "./views");

// Opens the session once every step of the sign-in passed, and returns the page to go to.
// dosPasosActivo says whether the account has a passkey; without one, a required second step sends the session
// to register it first.
const abrirSesion = async (req, res, user, { details = null, dosPasosActivo = false } = {}) => {
  const authToken = crypto.randomBytes(24).toString('hex');
  const shouldRemember = false;
  sessions.set(authToken, {
    dosPasosActivo,
    userId: user.id,
    credentialHash: user.password,
    email: user.email,
    isAdmin: Number(user.is_admin) === 1 || user.role === 'admin',
    role: Number(user.is_admin) === 1 ? 'admin' : (user.role || 'usuario'),
    mustChangePassword: Number(user.must_change_password) === 1,
    rememberMe: shouldRemember,
    lastActivity: Date.now()
  });
  res.cookie('auth', authToken, buildSessionCookieOptions(shouldRemember));
  writeAuditLog({ userId: user.id, userEmail: user.email, action: 'LOGIN', requestPath: '/login', statusCode: 302, ipAddress: req.ip, details });

  if (Number(user.must_change_password) === 1) return '/cambiar-contrasena';
  if (dosPasosObligatorio && !dosPasosActivo) return ACTIVAR_DOS_PASOS;
  const cuenta = await cuentas.get(user.id, userRoleOf(user)).catch(() => null);
  return cuenta?.preferencias.inicio || inicioPorDefecto(userRoleOf(user));
};

// The second step passed. The account is read again: it may have been disabled, or its password changed,
// in the minutes since the password was typed.
const completarLoginDosPasos = async (req, res, pendiente, metodo) => {
  const [rows] = await pool.execute('SELECT * FROM users WHERE id = ? AND is_active = 1', [pendiente.userId]);
  if (rows.length !== 1 || rows[0].password !== pendiente.credentialHash) return null;
  loginRateLimiter.recordSuccess(pendiente.email);
  return abrirSesion(req, res, rows[0], { details: { segundoPaso: metodo }, dosPasosActivo: true });
};

app.use('/verificar', createVerificacionRouter({
  store: dosPasos,
  pendientes: loginsPendientes,
  config: webauthn,
  completarLogin: completarLoginDosPasos,
  esperaMs: (req, pendiente) => loginRateLimiter.retryAfterMs(req.ip, pendiente.email),
  enviarCorreo: (email, datos) => notifyUser(email, 'codigo', datos),
  // The Telegram ID stays encrypted in the pending sign-in and is only read here, to address the message.
  enviarTelegram: enviarCodigoTelegram && (async (cifrado, datos) => {
    let chatId;
    try { chatId = decryptTelegramId(cifrado); } catch { return { sent: false }; }
    return chatId ? enviarCodigoTelegram(chatId, datos) : { sent: false };
  }),
  registrarFallo: (req, pendiente, motivo) => {
    loginRateLimiter.recordFailure(req.ip, pendiente.email);
    writeAuditLog({ userId: pendiente.userId, userEmail: pendiente.email, action: 'LOGIN_FAILED', requestPath: '/verificar',
      statusCode: 401, ipAddress: req.ip, details: { motivo: `Segundo paso: ${motivo}` } });
  },
}));

// The browser half of WebAuthn, served from the installed package so its version follows package.json.
const webauthnBrowserBundle = fileURLToPath(new URL('./node_modules/@simplewebauthn/browser/dist/bundle/index.umd.min.js', import.meta.url));
app.get('/vendor/simplewebauthn-browser.js', (_req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.type('application/javascript');
  res.sendFile(webauthnBrowserBundle);
});

app.post('/login', requireSameOrigin, async (req, res) => {
  const { email, password } = req.body;
    const normalizedEmail = String(email || '').trim().toLowerCase();

    const retryAfterMs = loginRateLimiter.retryAfterMs(req.ip, normalizedEmail);
    if (retryAfterMs > 0) {
        const minutes = Math.ceil(retryAfterMs / 60000);
        writeAuditLog({ userEmail: normalizedEmail, action: 'LOGIN_FAILED', requestPath: '/login', statusCode: 429, ipAddress: req.ip });
        res.setHeader('Retry-After', String(Math.ceil(retryAfterMs / 1000)));
        return res.status(429).render('index', { error: `Demasiados intentos fallidos. Intenta de nuevo en ${minutes} minuto(s).`, success: null });
    }

    // An address longer than any real one is refused before it is kept anywhere (the rate limiter remembers
    // failed addresses for a while); the attempt still counts against this IP.
    if (normalizedEmail.length > MAX_EMAIL_LENGTH) {
        loginRateLimiter.recordFailure(req.ip, '');
        writeAuditLog({ userEmail: normalizedEmail.slice(0, MAX_EMAIL_LENGTH), action: 'LOGIN_FAILED', requestPath: '/login', statusCode: 400, ipAddress: req.ip });
        return res.status(400).render('index', { error: 'Invalid credentials.', success: null });
    }

    if (!email || !password) {
        writeAuditLog({ userEmail: normalizedEmail, action: 'LOGIN_FAILED', requestPath: '/login', statusCode: 400, ipAddress: req.ip });
        return res.render('index', { error: 'Email and password are required.', success: null });
    }

    try {
        const [rows] = await pool.execute('SELECT * FROM users WHERE email = ? AND is_active = 1', [email]);
        if (rows.length === 0) {
            loginRateLimiter.recordFailure(req.ip, normalizedEmail);
            writeAuditLog({ userEmail: normalizedEmail, action: 'LOGIN_FAILED', requestPath: '/login', statusCode: 401, ipAddress: req.ip });
            return res.render('index', { error: 'Invalid credentials.', success: null });
        }

        const user = rows[0];
        const isMatch = await verifyPassword(password, user.password);

        if (!isMatch) {
            loginRateLimiter.recordFailure(req.ip, normalizedEmail);
            writeAuditLog({ userId: user.id, userEmail: user.email, action: 'LOGIN_FAILED', requestPath: '/login', statusCode: 401, ipAddress: req.ip });
            return res.render('index', { error: 'Invalid credentials.', success: null });
        }

        // With a passkey on the account the password alone opens nothing: the session waits for /verificar.
        if (await dosPasos.activo(user.id)) {
          const pendiente = loginsPendientes.crear({
            userId: user.id, email: user.email, credentialHash: user.password, telegramCifrado: user.telegram_id_encrypted || null,
          });
          res.cookie(PENDIENTE_COOKIE, pendiente, opcionesCookiePendiente());
          return res.redirect(303, '/verificar');
        }

        loginRateLimiter.recordSuccess(normalizedEmail);
        return res.redirect(await abrirSesion(req, res, user));
    } catch (error) {
        console.error(error.stack || error);
        writeAuditLog({ userEmail: normalizedEmail, action: 'LOGIN_FAILED', requestPath: '/login', statusCode: 500, ipAddress: req.ip });
        return res.render('index', { error: 'Internal server error.', success: null });
    }
});

app.get('/logout', (req, res) => {
  const token = getAuthToken(req);
  const session = token ? sessions.get(token) : null;
  if (session && !session.revoked) {
    // The page signs out by itself after 20 idle minutes (views/includes/scripts.ejs) and says so.
    writeAuditLog({ userId: session.userId, userEmail: session.email, action: 'LOGOUT', requestPath: '/logout', statusCode: 302,
      ipAddress: req.ip, details: { motivo: req.query.motivo === 'inactividad' ? 'Inactividad' : 'Cerró sesión' } });
  }
  if (token) endSession(token);

  res.clearCookie('auth', buildSessionCookieOptions());
  return res.redirect('/');
});

app.get('/api/route-toast', async (req, res) => {
  const token = getAuthToken(req);
  if (!token || !sessions.has(token)) {
    return res.status(401).json({ message: null, fileId: null });
  }

  const session = sessions.get(token);
  const now = Date.now();
  if (session.revoked || isSessionExpired(session, now)) {
    sessions.delete(token);
    res.clearCookie('auth', buildSessionCookieOptions());
    return res.status(401).json({ message: null, fileId: null });
  }

  const pendingToast = consumePendingRouteToast(session);
  return res.json({
    message: pendingToast ? pendingToast.message : null,
    fileId: pendingToast ? pendingToast.fileId : null,
    title: pendingToast?.title ?? null,
    url: pendingToast?.url ?? null,
  });
});

/**
 * @openapi
 * /health:
 *   get:
 *     summary: Health check básico
 *     tags: [Health]
 *     responses:
 *       200:
 *         description: La aplicación está funcionando
 */
app.get('/health', (_req, res) => {
  res.status(200).json({
    status: 'ok',
    uptime: Number(process.uptime().toFixed(2)),
    timestamp: new Date().toISOString(),
  });
});

/**
 * @openapi
 * /health/ready:
 *   get:
 *     summary: Verificación de disponibilidad de la base de datos
 *     tags: [Health]
 *     responses:
 *       200:
 *         description: La aplicación y la base de datos están listas
 *       503:
 *         description: La aplicación no está lista
 */
app.get('/health/ready', async (_req, res) => {
  try {
    const [rows] = await pool.query('SELECT 1 AS ok');
    const ready = Array.isArray(rows) && rows.length > 0;

    if (!ready) {
      return res.status(503).json({
        status: 'not-ready',
        timestamp: new Date().toISOString(),
        database: 'unavailable',
      });
    }

    return res.status(200).json({
      status: 'ready',
      timestamp: new Date().toISOString(),
      database: 'ok',
    });
  } catch (error) {
    return res.status(503).json({
      status: 'not-ready',
      timestamp: new Date().toISOString(),
      database: 'error',
    });
  }
});

// Carga la página de inicio
app.get("/", (req, res) => {
  res.render("index", { error: null, success: null });
});

// Installed app (PWA). The service worker lives at the root so its scope covers the whole site; it is checked
// for updates on every visit, so it is never cached. /app is where the installed app opens: the person's start
// page when signed in, the login otherwise (requireAuth sends them there).
app.get('/sw.js', (_req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Service-Worker-Allowed', '/');
  res.type('application/javascript');
  res.sendFile(fileURLToPath(new URL('./public/sw.js', import.meta.url)));
});
app.get('/app', requireAuth, (req, res) => res.redirect(paginaDeInicio(req.session)));

app.get('/terminos', (_req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=3600');
  return res.render('pages/terminos');
});

// UECS users get their own manual; everyone else reads the general one. Both live outside /public so only
// signed-in users can download them.
const manualesDir = fileURLToPath(new URL('./manuales/', import.meta.url));
app.get('/manual', requireAuth, (req, res) => {
  const file = req.session.role === 'uecs' ? 'manual-uecs.pdf' : 'manual-usuario.pdf';
  return res.sendFile(file, { root: manualesDir }, (error) => {
    if (error && !res.headersSent) res.status(404).send('El manual de usuario aún no está disponible.');
  });
});

app.get('/inicio', (req, res) => {
  res.render('inicio');
});

// This page sets the password without asking for the current one, which is only right for an account that must
// change it (a new account or an admin reset). Everyone else changes it from Mi cuenta, which asks for the current
// one, so an open session left unattended cannot be used to take over the account.
const soloCambioObligatorio = (req, res, next) => (req.session.mustChangePassword ? next() : res.redirect('/cuenta#contrasena'));

app.get('/cambiar-contrasena', requireAuth, soloCambioObligatorio, (req, res) => {
  return res.render('pages/cambiar-contrasena', { error: null });
});

app.post('/cambiar-contrasena', requireSameOrigin, requireAuth, soloCambioObligatorio, async (req, res, next) => {
  const password = String(req.body.password || '');
  const confirmPassword = String(req.body.confirmPassword || '');
  // Capture the credential before bcrypt yields; other requests may rotate sessions.
  const expectedCredentialHash = req.session.credentialHash;

  if (password.length < 8) {
    return res.status(400).render('pages/cambiar-contrasena', { error: 'La contraseña debe tener al menos 8 caracteres.' });
  }
  if (password !== confirmPassword) {
    return res.status(400).render('pages/cambiar-contrasena', { error: 'Las contraseñas no coinciden.' });
  }

  try {
    if (!await guardarContrasena(req, res, password, expectedCredentialHash)) return res.redirect('/');
    const notification = await notifyUser(req.session.email, 'changed');
    if (!notification.sent) {
      return res.render('pages/cambiar-contrasena', { error: `Contraseña actualizada. ${notification.warning}`, completed: true });
    }
    return res.redirect(paginaDeInicio(req.session));
  } catch (error) {
    return next(error);
  }
});

// Saves the new password only if the credential is still the one this session signed in with, then closes
// every session of the person (on other devices too) and leaves this request on a fresh one.
// Returns false, and signs this session out, when the password was changed elsewhere first.
async function guardarContrasena(req, res, password, expectedCredentialHash) {
  const passwordHash = await hashPassword(password);
  const [result] = await pool.execute(
    'UPDATE users SET password = ?, must_change_password = 0 WHERE id = ? AND BINARY password = ?',
    [passwordHash, req.session.userId, expectedCredentialHash],
  );
  if (result.affectedRows !== 1) {
    sessions.delete(getAuthToken(req));
    res.clearCookie('auth', buildSessionCookieOptions());
    return false;
  }
  revokeUserSessions(req.session.userId);
  // The old session object was just marked revoked; the fresh one starts clean.
  req.session = { ...req.session, credentialHash: passwordHash, mustChangePassword: false, lastActivity: Date.now(), revoked: false };
  const authToken = crypto.randomBytes(24).toString('hex');
  sessions.set(authToken, req.session);
  res.cookie('auth', authToken, buildSessionCookieOptions());
  notificar(req.session.userId, {
    title: 'Contraseña actualizada',
    message: 'Se cambió la contraseña de tu cuenta. Si no fuiste tú, avisa de inmediato al administrador.',
    url: '/cuenta',
  });
  return true;
}

// A password change from Mi cuenta asks for the current one, so an unattended open session cannot be used to
// take over the account. Wrong attempts count against the same limit as the login.
const cambiarContrasenaPropia = async (req, res, { actual, nueva }) => {
  const expectedCredentialHash = req.session.credentialHash;
  const retryAfterMs = loginRateLimiter.retryAfterMs(req.ip, req.session.email);
  if (retryAfterMs > 0) {
    return { error: `Demasiados intentos fallidos. Intenta de nuevo en ${Math.ceil(retryAfterMs / 60000)} minuto(s).` };
  }
  if (!await verifyPassword(actual, expectedCredentialHash)) {
    loginRateLimiter.recordFailure(req.ip, req.session.email);
    return { error: 'La contraseña actual no es correcta.' };
  }
  if (!await guardarContrasena(req, res, nueva, expectedCredentialHash)) return { ended: true };
  const notification = await notifyUser(req.session.email, 'changed');
  return { warning: notification.sent ? null : notification.warning };
};

// Removing a passkey or replacing the recovery codes asks for the password, under the same limit as the login,
// so an unattended open session cannot be used to turn the second step off.
const confirmarContrasena = async (req, password) => {
  const retryAfterMs = loginRateLimiter.retryAfterMs(req.ip, req.session.email);
  if (retryAfterMs > 0) return `Demasiados intentos fallidos. Intenta de nuevo en ${Math.ceil(retryAfterMs / 60000)} minuto(s).`;
  if (await verifyPassword(password, req.session.credentialHash)) return null;
  loginRateLimiter.recordFailure(req.ip, req.session.email);
  return 'La contraseña actual no es correcta.';
};

app.use('/cuenta/dos-pasos', requireAuth, createDosPasosCuentaRouter({
  store: dosPasos, config: webauthn, confirmarContrasena, avisar: notificar, obligatorio: dosPasosObligatorio,
}));
app.use('/cuenta', requireAuth, createCuentaRouter(pool, {
  cuentas, notificaciones, cambiarContrasena: cambiarContrasenaPropia, dosPasos, dosPasosDisponible: Boolean(webauthn),
  dosPasosObligatorio,
}));

// Where a session without a passkey waits until it registers one. Right after that it shows the recovery codes
// once, with the way into the app.
app.get(ACTIVAR_DOS_PASOS, requireAuth, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const codigos = req.session.flash?.codigos || null;
  delete req.session.flash;
  if (req.session.dosPasosActivo && !codigos) return res.redirect(paginaDeInicio(req.session));
  return res.render('pages/activar-dos-pasos', { codigos, inicio: paginaDeInicio(req.session) });
});

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const generateSecurePassword = () => crypto.randomBytes(24).toString('base64url');

// Every admin form redirects after saving (so reloading never repeats the action) and leaves its
// result in the session; messages never come from the URL, where anyone could write them.
const redirectWithFlash = (req, res, path, { message = null, error = null, toast = null } = {}) => {
  if (req.session) req.session.flash = { message, error, toast };
  return res.redirect(303, path);
};

const takeFlash = (req, res) => {
  const flash = req.session?.flash || {};
  if (req.session) delete req.session.flash;
  if (flash.toast) {
    res.locals.toastMessage = flash.toast.message;
    res.locals.toastTitle = flash.toast.title;
  }
  return { message: flash.message || null, error: flash.error || null };
};

const toUsers = (req, res, flash) => redirectWithFlash(req, res, '/usuarios', flash);

app.get('/usuarios', requireAdmin, async (req, res, next) => {
  try {
    const [{ users, counts }, conDosPasos] = await Promise.all([listarUsuarios(pool, decryptTelegramId), dosPasos.usuariosConDosPasos()]);
    return res.render('pages/usuarios', {
      ...takeFlash(req, res), users, counts, roleLabels, roleDescriptions, userRoles, userPuestos, puestoLabels, conDosPasos,
      currentUserIsInitialAdmin: users.some((user) => user.id === req.session.userId && user.isInitialAdmin),
    });
  } catch (error) {
    return next(error);
  }
});

app.post('/medidores/google-geocoding/reiniciar', requireAdmin, async (req, res, next) => {
  try {
    await resetGoogleGeocodingQuota(pool);
    return redirectWithFlash(req, res, '/medidores', { message: 'Contador de Google Geocoding reiniciado y servicio desbloqueado.' });
  } catch (error) {
    return next(error);
  }
});

app.get('/auditoria', requireAdmin, async (req, res, next) => {
  try {
    let selection;
    let filterError = null;
    try {
      selection = buildAuditFilters(req.query);
    } catch (error) {
      filterError = error.message;
      selection = buildAuditFilters();
      for (const key of Object.keys(selection.filters)) {
        if (typeof req.query[key] === 'string') selection.filters[key] = req.query[key].slice(0, 255);
      }
    }
    const page = Math.max(Number.parseInt(req.query.page, 10) || 1, 1);
    const result = filterError
      ? { entries: [], summary: { total: 0, usuarios: 0, errores: 0, denegados: 0, fallidos: 0 }, failedByIp: [], page: 1, totalPages: 1,
        users: (await pool.query("SELECT DISTINCT user_email FROM audit_logs WHERE user_email <> '' ORDER BY user_email"))[0] }
      : await consultarAuditoria(pool, selection, page);
    return res.status(filterError ? 400 : 200).render('pages/auditoria', {
      ...result, filters: selection.filters, filterError, auditActionLabels, auditResources, auditResults, auditOrigins, auditFilterQuery,
      exportLimit: AUDIT_EXPORT_LIMIT,
    });
  } catch (error) {
    next(error);
  }
});

// Files the browser builds itself (Coincidencias, Planeación geográfica, the Red telefónica image) never reach
// the server, so the page reports each download here.
app.post('/auditoria/exportacion', requireAuth, (req, res) => {
  const text = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '');
  const pagina = text(req.body?.pagina, 200).split('?')[0];
  const archivo = text(req.body?.archivo, 200);
  if (!pagina.startsWith('/') || !archivo) return res.status(400).end();
  writeAuditLog({ userId: req.session.userId, userEmail: req.session.email, action: 'EXPORT', requestPath: pagina, statusCode: 200,
    ipAddress: req.ip, registro: `Archivo: ${archivo}`, details: { archivo, metodo: 'Descarga desde el navegador' } });
  return res.status(204).end();
});

app.get('/auditoria/exportar', requireAdmin, async (req, res, next) => {
  let selection;
  try {
    selection = buildAuditFilters(req.query);
  } catch (error) {
    return res.status(400).type('text/plain').send(error.message);
  }
  try {
    const { csv } = await exportarAuditoriaCsv(pool, selection);
    const stamp = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Disposition', `attachment; filename="auditoria-${stamp}.csv"`);
    return res.type('text/csv; charset=utf-8').send(csv);
  } catch (error) {
    return next(error);
  }
});

app.use('/red-telefonica', requireAdmin, createRedTelefonicaRouter(pool));

app.get('/medidores', requireAdmin, async (req, res, next) => {
  try {
    return res.render('pages/medidores', {
      ...await obtenerMedidores(pool),
      ...takeFlash(req, res),
      cartoApiKey: process.env.CARTO_API_KEY || '',
    });
  } catch (error) {
    return next(error);
  }
});

// Polled by the open page; listed as a background path so it does not flood the audit log.
app.get('/medidores/resumen', requireAdmin, async (req, res, next) => {
  try {
    return res.render('partials/medidores-resumen', await obtenerMedidores(pool));
  } catch (error) {
    return next(error);
  }
});

app.post('/usuarios', requireAdmin, async (req, res, next) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  const role = userRoles.includes(req.body.role) ? req.body.role : 'usuario';
  if (!EMAIL_PATTERN.test(email)) {
    return toUsers(req, res, { error: 'Ingresa un correo electrónico válido.' });
  }

  const generatedPassword = generateSecurePassword();
  try {
    const passwordHash = await hashPassword(generatedPassword);
    await pool.execute('INSERT INTO users (email, password, is_admin, role, must_change_password) VALUES (?, ?, ?, ?, 1)', [email, passwordHash, role === 'admin' ? 1 : 0, role]);
    const notification = await notifyUser(email, 'created', { temporaryPassword: generatedPassword });
    return toUsers(req, res, {
      error: notification.sent ? null : `${notification.warning} Restablece la contraseña para recuperar el acceso del usuario.`,
      message: notification.sent
        ? `Usuario creado para ${email}. La contraseña temporal se envió a su correo.`
        : `Usuario creado para ${email}. No se pudo enviar la contraseña temporal.`,
    });
  } catch (error) {
    if (error.code === 'ER_DUP_ENTRY') {
      return toUsers(req, res, { error: 'Ese correo ya está registrado.' });
    }
    return next(error);
  }
});

// Only the initial administrator may change their own role, status or password.
const protectsInitialAdmin = (target, req) => Number(target.is_initial_admin) === 1 && target.id !== req.session.userId;

app.post('/usuarios/:id/restablecer-contrasena', requireAdmin, async (req, res, next) => {
  const userId = Number.parseInt(req.params.id, 10);
  if (!Number.isSafeInteger(userId) || userId < 1) return toUsers(req, res, { error: 'Usuario inválido.' });

  try {
    const [users] = await pool.execute('SELECT id, is_initial_admin, email FROM users WHERE id = ?', [userId]);
    if (users.length !== 1) return toUsers(req, res, { error: 'Usuario no encontrado.' });
    if (protectsInitialAdmin(users[0], req)) {
      return toUsers(req, res, { error: 'Solo el administrador inicial puede cambiar su contraseña.' });
    }

    const generatedPassword = generateSecurePassword();
    const passwordHash = await hashPassword(generatedPassword);
    const [result] = await pool.execute('UPDATE users SET password = ?, must_change_password = 1 WHERE id = ?', [passwordHash, userId]);
    if (result.affectedRows !== 1) return toUsers(req, res, { error: 'Usuario no encontrado.' });
    revokeUserSessions(userId);
    if (userId === req.session.userId) res.clearCookie('auth', buildSessionCookieOptions());
    const notification = await notifyUser(users[0].email, 'reset', { temporaryPassword: generatedPassword });
    return toUsers(req, res, {
      message: notification.sent
        ? 'Contraseña restablecida. La contraseña temporal se envió al correo del usuario.'
        : 'Contraseña restablecida. No se pudo enviar la contraseña temporal.',
      error: notification.sent ? null : `${notification.warning} Revisa la configuración del correo y vuelve a restablecer la contraseña para generar y enviar una nueva.`,
    });
  } catch (error) {
    return next(error);
  }
});

// For someone who lost their phone and their recovery codes: removes every passkey and code, so the next sign-in
// asks only for the password. Their open sessions are closed.
app.post('/usuarios/:id/restablecer-dos-pasos', requireAdmin, async (req, res, next) => {
  const userId = Number.parseInt(req.params.id, 10);
  if (!Number.isSafeInteger(userId) || userId < 1) return toUsers(req, res, { error: 'Usuario inválido.' });

  try {
    const [users] = await pool.execute('SELECT id, is_initial_admin, email FROM users WHERE id = ?', [userId]);
    if (users.length !== 1) return toUsers(req, res, { error: 'Usuario no encontrado.' });
    if (protectsInitialAdmin(users[0], req)) {
      return toUsers(req, res, { error: 'Solo el administrador inicial puede quitar su verificación en dos pasos.' });
    }
    if (!await dosPasos.eliminarTodo(userId)) {
      return toUsers(req, res, { message: `${users[0].email} no tenía la verificación en dos pasos activada.` });
    }
    revokeUserSessions(userId);
    if (userId === req.session.userId) res.clearCookie('auth', buildSessionCookieOptions());
    notificar(userId, {
      title: 'Verificación en dos pasos',
      message: 'Un administrador quitó las llaves de acceso de tu cuenta. Al iniciar sesión registra de nuevo tu dispositivo.',
      url: '/cuenta#dos-pasos',
    });
    return toUsers(req, res, { message: `Verificación en dos pasos quitada a ${users[0].email}. Se cerraron sus sesiones.` });
  } catch (error) {
    return next(error);
  }
});

app.post('/usuarios/:id/rol', requireAdmin, async (req, res, next) => {
  const userId = Number.parseInt(req.params.id, 10);
  const role = userRoles.includes(req.body.role) ? req.body.role : 'usuario';
  const isAdmin = role === 'admin';
  if (!Number.isSafeInteger(userId) || userId < 1) return toUsers(req, res, { error: 'Usuario inválido.' });
  if (userId === req.session.userId && !isAdmin) return toUsers(req, res, { error: 'No puedes quitarte tu propio acceso de administrador.' });

  try {
    const [targets] = await pool.execute('SELECT id, email, is_admin, role, is_initial_admin FROM users WHERE id = ?', [userId]);
    if (targets.length !== 1) return toUsers(req, res, { error: 'Usuario no encontrado.' });
    const target = targets[0];
    if (protectsInitialAdmin(target, req)) {
      return toUsers(req, res, { error: 'Solo el administrador inicial puede cambiar su propio rol.' });
    }
    if (userRoleOf(target) === role) {
      return toUsers(req, res, { message: `${target.email} ya tiene el rol ${roleLabels[role]}; no se hizo ningún cambio.` });
    }

    // Only demoting the last administrator is blocked; other users can move between non-admin roles freely.
    if (!isAdmin) {
      const [[{ adminCount, targetIsAdmin }]] = await pool.execute(
        `SELECT SUM(is_admin = 1 OR role = 'admin') AS adminCount,
                MAX(id = ? AND (is_admin = 1 OR role = 'admin')) AS targetIsAdmin
         FROM users`,
        [userId],
      );
      if (Number(targetIsAdmin) === 1 && Number(adminCount) <= 1) return toUsers(req, res, { error: 'Debe existir al menos un administrador.' });
    }

    const [result] = await pool.execute('UPDATE users SET is_admin = ?, role = ? WHERE id = ?', [isAdmin ? 1 : 0, role, userId]);
    if (result.affectedRows !== 1) return toUsers(req, res, { error: 'Usuario no encontrado.' });
    return toUsers(req, res, { message: `Rol de ${target.email} cambiado a ${roleLabels[role]}.` });
  } catch (error) {
    return next(error);
  }
});

// The job title only decides the task slots a person can fill, so it does not touch sessions or access.
app.post('/usuarios/:id/puesto', requireAdmin, async (req, res, next) => {
  const userId = Number.parseInt(req.params.id, 10);
  const puesto = userPuestos.includes(req.body.puesto) ? req.body.puesto : null;
  if (!Number.isSafeInteger(userId) || userId < 1) return toUsers(req, res, { error: 'Usuario inválido.' });

  try {
    await ensureUserPuesto(pool);
    const [targets] = await pool.execute('SELECT email FROM users WHERE id = ?', [userId]);
    if (targets.length !== 1) return toUsers(req, res, { error: 'Usuario no encontrado.' });
    await pool.execute('UPDATE users SET puesto = ? WHERE id = ?', [puesto, userId]);
    return toUsers(req, res, {
      message: puesto ? `Puesto de ${targets[0].email} cambiado a ${puestoLabels[puesto]}.` : `${targets[0].email} quedó sin puesto.`,
    });
  } catch (error) {
    return next(error);
  }
});

app.post('/usuarios/:id/telegram', requireAdmin, async (req, res, next) => {
  const userId = Number.parseInt(req.params.id, 10);
  const telegramId = String(req.body.telegramId || '').trim();
  if (!Number.isSafeInteger(userId) || userId < 1) return toUsers(req, res, { error: 'Usuario inválido.' });
  if (telegramId && !/^[1-9]\d{0,19}$/.test(telegramId)) return toUsers(req, res, { error: 'El ID de Telegram debe ser numérico.' });

  try {
    const [users] = await pool.execute('SELECT id, email, telegram_id_hash FROM users WHERE id = ?', [userId]);
    if (users.length !== 1) return toUsers(req, res, { error: 'Usuario no encontrado.' });
    // Saving the same ID again must not restart the bot for everyone.
    if ((telegramId ? telegramIdHash(telegramId) : null) === (users[0].telegram_id_hash || null)) {
      return toUsers(req, res, { message: `El ID de Telegram de ${users[0].email} no cambió.` });
    }
    if (!telegramId) {
      await pool.execute('UPDATE users SET telegram_id_encrypted = NULL, telegram_id_hash = NULL WHERE id = ?', [userId]);
    } else {
      const { encrypted, hash } = encryptTelegramId(telegramId);
      await pool.execute('UPDATE users SET telegram_id_encrypted = ?, telegram_id_hash = ? WHERE id = ?', [encrypted, hash, userId]);
    }
    const message = telegramId ? `ID de Telegram de ${users[0].email} actualizado.` : `Telegram desvinculado de ${users[0].email}.`;
    try {
      await restartTelegramBot();
    } catch (restartError) {
      console.error('No se pudo reiniciar el bot de Telegram:', restartError.message);
      return toUsers(req, res, {
        message,
        error: 'El ID se guardó, pero no se pudo reiniciar el bot. Revisa el proceso de Telegram en PM2.',
      });
    }
    return toUsers(req, res, { message, toast: { message: 'Bot actualizado', title: 'Telegram' } });
  } catch (error) {
    if (error.code === 'ER_DUP_ENTRY') return toUsers(req, res, { error: 'Ese ID de Telegram ya está vinculado a otro usuario.' });
    return next(error);
  }
});

app.post('/usuarios/:id/estado', requireAdmin, async (req, res, next) => {
  const userId = Number.parseInt(req.params.id, 10);
  const isActive = req.body.isActive === '1';
  if (!Number.isSafeInteger(userId) || userId < 1) return toUsers(req, res, { error: 'Usuario inválido.' });
  if (userId === req.session.userId && !isActive) return toUsers(req, res, { error: 'No puedes deshabilitar tu propia cuenta.' });

  try {
    const [users] = await pool.execute('SELECT id, email, is_initial_admin FROM users WHERE id = ?', [userId]);
    if (users.length !== 1) return toUsers(req, res, { error: 'Usuario no encontrado.' });
    if (protectsInitialAdmin(users[0], req)) {
      return toUsers(req, res, { error: 'El administrador inicial no puede ser deshabilitado por otro usuario.' });
    }
    const [result] = await pool.execute('UPDATE users SET is_active = ? WHERE id = ?', [isActive ? 1 : 0, userId]);
    if (result.affectedRows !== 1) return toUsers(req, res, { error: 'Usuario no encontrado.' });
    if (!isActive) revokeUserSessions(userId);
    return toUsers(req, res, { message: `${users[0].email} ${isActive ? 'habilitado' : 'deshabilitado'}.` });
  } catch (error) {
    return next(error);
  }
});

// Usa el enrutador para las rutas relacionadas con estudiantes
app.use("/", router);

app.use((req, res) => {
  if (req.path === '/api' || req.path.startsWith('/api/')) {
    return res.status(404).json({ error: 'Ruta no encontrada.' });
  }
  return res.status(404).render('404');
});

app.use(handleErrors);

const CERT_DIR = path.resolve('./certs');
const hasConfiguredTls = Boolean(process.env.TLS_KEY_PATH || process.env.TLS_CERT_PATH);
if (hasConfiguredTls && (!process.env.TLS_KEY_PATH || !process.env.TLS_CERT_PATH)) {
  throw new Error('Configura TLS_KEY_PATH y TLS_CERT_PATH juntos.');
}
// New filenames prevent automatic reuse of credentials previously tracked by Git.
const CERT_KEY_PATH = hasConfiguredTls ? path.resolve(process.env.TLS_KEY_PATH) : path.join(CERT_DIR, 'runtime-server.key');
const CERT_CERT_PATH = hasConfiguredTls ? path.resolve(process.env.TLS_CERT_PATH) : path.join(CERT_DIR, 'runtime-server.crt');
const HOST = process.env.HOST || '0.0.0.0';
const PORT = Number(process.env.PORT || 3600);
const HTTPS_PORT = Number(process.env.HTTPS_PORT || 3443);

const ensureLocalCerts = () => {
  const keyExists = fs.existsSync(CERT_KEY_PATH);
  const certExists = fs.existsSync(CERT_CERT_PATH);
  if (keyExists && certExists) return;
  if (hasConfiguredTls || keyExists || certExists) {
    throw new Error('Falta el par TLS configurado. No se sobrescriben credenciales existentes.');
  }
  if (!fs.existsSync(CERT_DIR)) {
    fs.mkdirSync(CERT_DIR, { recursive: true });
  }

  console.log('Generando certificados HTTPS auto-firmados para desarrollo local...');
  const attrs = [{ name: 'commonName', value: 'localhost' }];
  const pems = selfsigned.generate(attrs, {
    algorithm: 'sha256',
    days: 365,
    keySize: 2048,
    extensions: [
      { name: 'basicConstraints', cA: true },
      { name: 'keyUsage', keyCertSign: true, digitalSignature: true, keyEncipherment: true },
      { name: 'subjectAltName', altNames: [{ type: 2, value: 'localhost' }, { type: 7, ip: '127.0.0.1' }] },
    ],
  });

  fs.writeFileSync(CERT_KEY_PATH, pems.private, { flag: 'wx', mode: 0o600 });
  fs.writeFileSync(CERT_CERT_PATH, pems.cert, { flag: 'wx', mode: 0o600 });
  console.log('Certificados HTTPS generados en:', CERT_DIR);
};


// Managed hosting terminates public HTTPS and forwards HTTP to PORT.
const serverProtocol = process.env.SERVER_PROTOCOL || (process.env.NODE_ENV === 'production' ? 'http' : 'https');
if (!['http', 'https'].includes(serverProtocol)) {
  throw new Error('SERVER_PROTOCOL debe ser http o https.');
}
if (serverProtocol === 'http') {
  http.createServer(app).listen(PORT, HOST, () => console.log(`Servidor HTTP en ${HOST}:${PORT}`));
} else {
  ensureLocalCerts();
  https.createServer({
    key: fs.readFileSync(CERT_KEY_PATH),
    cert: fs.readFileSync(CERT_CERT_PATH),
  }, app).listen(HTTPS_PORT, HOST, () => console.log(`Servidor HTTPS en ${HOST}:${HTTPS_PORT}`));
}

startImeiMetadataDailyJob((result) => {
  if (result && result.error) {
    console.log('Error en la revisión diaria de IMEI:', result.error);
  } else if (result && result.processed) {
    console.log(`Revisión diaria de IMEI completada: ${result.processed} registros revisados, ${result.updated} actualizados`);
  }
});
