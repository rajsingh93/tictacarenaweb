'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const compression = require('compression');
const helmet = require('helmet');
const cors = require('cors');
const cookieParser = require('cookie-parser');

const env = require('./config/env');
const routes = require('./routes');
const { apiLimiter, writeLimiter } = require('./middleware/rateLimit');
const { notFound, errorHandler } = require('./middleware/error');
const { admin } = require('./config/supabase');
const { originAllowed } = require('./utils/origin');
const { ApiError } = require('./utils/ApiError');
const metrics = require('./utils/metrics');

const FRONTEND_BASE = path.join(__dirname, '..', '..', 'frontend');
const FRONTEND_DIST = path.join(__dirname, '..', '..', 'dist');
const FRONTEND_DIR = fs.existsSync(FRONTEND_DIST) ? FRONTEND_DIST : FRONTEND_BASE;
const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

// Every servable HTML page is resolved once at boot so the catch-all handler
// never performs synchronous filesystem work on the event loop per request.
const HTML_ROUTES = (function buildHtmlRoutes(baseDir) {
  const routes = new Map();
  if (!env.serveFrontend) return routes;

  const walk = (dir, prefix) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (_) {
      return;
    }
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      if (entry.isDirectory()) {
        walk(path.join(dir, entry.name), `${prefix}${entry.name}/`);
      } else if (entry.name.endsWith('.html')) {
        routes.set(`/${prefix}${entry.name}`, path.join(dir, entry.name));
      }
    }
  };

  walk(baseDir, '');
  return routes;
})(FRONTEND_DIR);

const HTML_ALIASES = new Map([
  ['home', '/index.html'],
  ['index', '/index.html'],
  ['friends', '/pages/friends-list.html'],
  ['admin', '/admin/index.html']
]);

function resolveHtmlFile(requestPath) {
  const requested = requestPath === '/' ? 'index.html' : requestPath.replace(/^\/+|\/+$/g, '');
  const cleanKey = requested.replace(/\.html$/i, '').toLowerCase();
  const aliasTarget = HTML_ALIASES.get(cleanKey);
  if (aliasTarget && HTML_ROUTES.has(aliasTarget)) {
    return HTML_ROUTES.get(aliasTarget);
  }
  // `pages/<name>.html` wins over a same-named file at the root, matching the
  // previous lookup order.
  if (!requested.endsWith('.html')) {
    const asPage = HTML_ROUTES.get(`/pages/${requested}.html`);
    if (asPage) return asPage;
  }
  const direct = HTML_ROUTES.get(`/${requested}`);
  if (direct) return direct;
  if (requested.endsWith('.html')) return null;
  return HTML_ROUTES.get(`/${requested}.html`) || null;
}

const HEALTH_CACHE_MS = 3000;
// Maintenance state is read before many API routes. A few seconds of cache
// removes a database round trip from those requests without making an
// operator wait for the switch to take effect.
const MAINTENANCE_CACHE_MS = 5000;
let healthCache = null;
let maintenanceCache = null;

function websocketOrigin(origin) {
  try {
    const url = new URL(origin);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return `${url.protocol === 'https:' ? 'wss:' : 'ws:'}//${url.host}`;
  } catch (_) {
    return null;
  }
}

function contentSecurityPolicy() {
  const connectSrc = new Set(["'self'", 'https://www.google-analytics.com', 'https://region1.google-analytics.com']);
  const scriptSrc = new Set([
    "'self'",
    "'unsafe-inline'",
    'https://www.googletagmanager.com',
    'https://www.google-analytics.com'
  ]);
  if (env.isProduction) {
    [env.siteUrl, ...env.corsOrigins].forEach((origin) => {
      if (!origin) return;
      connectSrc.add(origin);
      scriptSrc.add(origin);
      const ws = websocketOrigin(origin);
      if (ws) connectSrc.add(ws);
    });
  } else {
    connectSrc.add('http:');
    connectSrc.add('https:');
    connectSrc.add('ws:');
    connectSrc.add('wss:');
    scriptSrc.add('http:');
    scriptSrc.add('https:');
  }

  return {
    useDefaults: false,
    directives: {
      defaultSrc: ["'self'"],
      baseUri: ["'self'"],
      objectSrc: ["'none'"],
      frameAncestors: ["'none'"],
      formAction: ["'self'"],
      scriptSrc: [...scriptSrc],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", 'data:', 'blob:', 'https:'],
      fontSrc: ["'self'", 'data:'],
      mediaSrc: ["'self'"],
      workerSrc: ["'self'", 'blob:'],
      connectSrc: [...connectSrc],
      ...(env.isProduction ? { upgradeInsecureRequests: [] } : {})
    }
  };
}

function requestOrigin(req) {
  const origin = req.get('origin');
  if (origin) return origin;
  const referer = req.get('referer');
  if (!referer) return null;
  try {
    return new URL(referer).origin;
  } catch (_) {
    return null;
  }
}

function guardStateChangingRequests(req, res, next) {
  if (!WRITE_METHODS.has(req.method)) return next();
  const origin = requestOrigin(req);
  if (origin) {
    if (originAllowed(origin)) return next();
    return next(ApiError.forbidden('ORIGIN_NOT_ALLOWED', 'This request came from an untrusted origin'));
  }
  const isWebhook = req.originalUrl?.startsWith('/api/topup/webhook');
  if (isWebhook) return next();

  const fetchSite = String(req.get('sec-fetch-site') || '').toLowerCase();
  if (fetchSite === 'cross-site') {
    return next(ApiError.forbidden('ORIGIN_NOT_ALLOWED', 'Cross-site state-changing request blocked'));
  }
  // In production, authenticated cookie writes without Bearer auth must include an allowed Origin/Referer.
  const hasSessionCookie = Boolean(req.cookies?.[env.sessionCookie]);
  const hasBearer = /^Bearer\s+/i.test(String(req.get('authorization') || ''));
  if (env.isProduction && hasSessionCookie && !hasBearer && fetchSite !== 'same-origin' && fetchSite !== 'same-site') {
    return next(ApiError.forbidden('ORIGIN_REQUIRED', 'Origin header required for authenticated requests'));
  }
  return next();
}

function createApp() {
  const app = express();

  app.set('trust proxy', 1);
  app.disable('x-powered-by');

  app.set('etag', 'weak');
  app.set('json spaces', 0);
  app.use(compression());

  app.use(
    helmet({
      contentSecurityPolicy: contentSecurityPolicy(),
      crossOriginEmbedderPolicy: false,
      crossOriginResourcePolicy: { policy: 'cross-origin' }
    })
  );

  app.use((req, res, next) => {
    res.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
    next();
  });
  app.use((req, res, next) => {
    req.id = req.get('x-request-id') || crypto.randomBytes(6).toString('hex');
    res.set('X-Request-Id', req.id);
    const started = process.hrtime.bigint();
    res.on('finish', () => {
      const ms = Number(process.hrtime.bigint() - started) / 1e6;
      metrics.recordRequest(req.method, req.originalUrl, res.statusCode, ms);
      if (ms >= 1000 || res.statusCode >= 500) {
        console.error(`[${req.method} ${req.originalUrl}] ${res.statusCode} ${ms.toFixed(0)}ms`);
      }
    });
    next();
  });

  app.use(
    cors({
      origin(origin, callback) {
        if (originAllowed(origin)) return callback(null, true);
        return callback(null, false);
      },
      credentials: true,
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Accept', 'Authorization', 'X-Request-Id'],
      exposedHeaders: ['X-Request-Id'],
      maxAge: 86400
    })
  );

  app.use(express.json({ limit: '1mb' }));
  app.use(express.urlencoded({ extended: true, limit: '1mb' }));
  app.use(cookieParser());

  app.get('/api/health', async (req, res) => {
    if (healthCache && Date.now() - healthCache.at < HEALTH_CACHE_MS) {
      return res.status(healthCache.status).json(healthCache.payload);
    }
    const payload = {
      ok: true,
      service: 'tictacarena',
      environment: env.nodeEnv,
      time: new Date().toISOString()
    };
    try {
      const { error } = await admin.from('app_settings').select('key').limit(1);
      payload.database = error ? 'unreachable' : 'ok';
      payload.ok = !error;
      if (error) payload.database_error = 'DATABASE_UNAVAILABLE';
    } catch (error) {
      payload.database = 'unreachable';
      payload.ok = false;
    }
    const status = payload.ok ? 200 : 503;
    healthCache = { at: Date.now(), status, payload };
    res.status(status).json(payload);
  });

  async function getMaintenanceState() {
    if (maintenanceCache && Date.now() - maintenanceCache.at < MAINTENANCE_CACHE_MS) {
      return maintenanceCache.payload;
    }
    try {
      const { data } = await admin
        .from('app_settings')
        .select('value')
        .eq('key', 'maintenance')
        .maybeSingle();
      const payload = {
        maintenance: Boolean(data?.value?.enabled),
        message: data?.value?.message || '',
        ends_at: data?.value?.ends_at || null
      };
      maintenanceCache = { at: Date.now(), payload };
      return payload;
    } catch (_) {
      return { maintenance: false, message: '', ends_at: null };
    }
  }

  app.get('/api/maintenance', async (req, res, next) => {
    try {
      const payload = await getMaintenanceState();
      res.json(payload);
    } catch (error) {
      next(error);
    }
  });

  app.use('/api', apiLimiter);
  app.use('/api', guardStateChangingRequests);
  app.use('/api', (req, res, next) => {
    res.set('Cache-Control', 'no-store, max-age=0');
    // The crawler files are intentionally public; every other API response is not.
    if (req.path !== '/robots.txt' && req.path !== '/sitemap.xml') {
      res.set('X-Robots-Tag', 'noindex, nofollow');
    }
    if (WRITE_METHODS.has(req.method)) return writeLimiter(req, res, next);
    next();
  });

  // Intercept state-changing and game API requests during maintenance
  app.use('/api', async (req, res, next) => {
    if (
      req.path.startsWith('/admin') ||
      req.path.startsWith('/auth') ||
      req.path === '/maintenance' ||
      req.path === '/config' ||
      req.path.startsWith('/cms') ||
      req.path === '/health' ||
      req.path === '/support/notify' ||
      req.path.startsWith('/public')
    ) {
      return next();
    }
    try {
      const state = await getMaintenanceState();
      if (state.maintenance) {
        return res.status(503).json({
          error: 'MAINTENANCE',
          code: 'MAINTENANCE',
          message: state.message || 'TicTacArena is currently undergoing scheduled maintenance. Please check back shortly.'
        });
      }
    } catch (_) {}
    next();
  });

  app.use('/api', routes);
  app.use('/api', notFound);

  if (env.serveFrontend) {
    // Intercept user-facing HTML requests when maintenance mode is active
    app.use(async (req, res, next) => {
      if (req.path.startsWith('/api/')) return next();
      const ext = path.extname(req.path).toLowerCase();
      if (ext && ext !== '.html') return next();

      const isMaintPath = req.path === '/pages/maintenance.html' || req.path === '/maintenance.html' || req.path === '/maintenance' || req.path === '/pages/maintenance';
      const isAdminPath = req.path.startsWith('/admin') || req.path.startsWith('/pages/admin');

      if (!isMaintPath && !isAdminPath) {
        try {
          const state = await getMaintenanceState();
          if (state.maintenance) {
            res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
            return res.redirect(302, '/pages/maintenance.html');
          }
        } catch (_) {}
      } else if (isMaintPath) {
        try {
          const state = await getMaintenanceState();
          if (!state.maintenance) {
            res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
            return res.redirect(302, '/');
          }
        } catch (_) {}
      }
      next();
    });

    app.use(
      express.static(FRONTEND_DIR, {
        extensions: ['html'],
        index: 'index.html',
        maxAge: 0,
        immutable: false,
        setHeaders(res, filePath) {
          if (/\.html?$/i.test(filePath)) {
            res.setHeader('Cache-Control', 'no-cache');
          } else if (env.isProduction && /\.(?:js|mjs|css)$/i.test(filePath)) {
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          } else if (/\.(?:png|jpe?g|gif|webp|svg|ico|woff2?|ttf|otf)$/i.test(filePath)) {
            res.setHeader('Cache-Control', env.isProduction ? 'public, max-age=604800, immutable' : 'no-cache');
          } else {
            res.setHeader('Cache-Control', 'no-cache');
          }
        }
      })
    );

    app.get('*', async (req, res, next) => {
      if (req.path.startsWith('/api/')) return next();
      if (path.extname(req.path) && !req.path.endsWith('.html')) {
        return res.status(404).send('Not found');
      }

      const isMaintPath = req.path === '/pages/maintenance.html' || req.path === '/maintenance.html' || req.path === '/maintenance' || req.path === '/pages/maintenance';
      const isAdminPath = req.path.startsWith('/admin') || req.path.startsWith('/pages/admin');
      if (!isMaintPath && !isAdminPath) {
        try {
          const state = await getMaintenanceState();
          if (state.maintenance) {
            res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
            return res.redirect(302, '/pages/maintenance.html');
          }
        } catch (_) {}
      }
      const file = resolveHtmlFile(req.path);
      res.setHeader('Cache-Control', 'no-cache');
      return res.sendFile(file || path.join(FRONTEND_DIR, 'index.html'), (error) => {
        if (error) {
          if (error.code === 'ENOENT') return res.sendFile(path.join(FRONTEND_DIR, 'index.html'));
          return next(error);
        }
      });
    });
  } else {
    app.get('/', (req, res) => {
      res.json({ service: 'tictacarena', status: 'ok', docs: '/api/health' });
    });
  }

  app.use(errorHandler);

  return app;
}

function clearMaintenanceCache() {
  maintenanceCache = null;
}

module.exports = { createApp, FRONTEND_DIR, clearMaintenanceCache };
