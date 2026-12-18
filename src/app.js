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

const PRECOMPRESSED_EXTS = new Set(['.html', '.htm', '.css', '.js', '.mjs', '.json', '.svg', '.txt', '.xml', '.webmanifest']);

function walkFiles(dir) {
  const out = [];
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (_) {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else out.push(full);
  }
  return out;
}

// Map original asset paths to their build-time Brotli/Gzip sidecars once at
// boot, so protocol negotiation never touches the filesystem.
const PRECOMPRESSED_ASSETS = (function buildPrecompressedMap(baseDir) {
  const map = new Map();
  if (!env.serveFrontend) return map;
  for (const file of walkFiles(baseDir)) {
    if (file.endsWith('.br') || file.endsWith('.gz')) continue;
    if (!PRECOMPRESSED_EXTS.has(path.extname(file).toLowerCase())) continue;
    const brPath = fs.existsSync(`${file}.br`) ? `${file}.br` : null;
    const gzPath = fs.existsSync(`${file}.gz`) ? `${file}.gz` : null;
    if (!brPath && !gzPath) continue;
    const stat = fs.statSync(file);
    map.set(path.resolve(file), {
      br: brPath,
      gz: gzPath,
      brSize: brPath ? fs.statSync(brPath).size : 0,
      gzSize: gzPath ? fs.statSync(gzPath).size : 0,
      size: stat.size,
      mtimeMs: stat.mtimeMs
    });
  }
  return map;
})(FRONTEND_DIR);

function encodingQuality(header, coding) {
  const value = String(header || '');
  if (!value) return 0;
  let explicit = null;
  let wildcard = null;
  for (const part of value.split(',')) {
    const pieces = part.trim().split(';');
    const name = pieces.shift()?.trim().toLowerCase();
    if (!name) continue;
    let q = 1;
    for (const param of pieces) {
      const m = /^q=([0-9.]+)$/i.exec(param.trim());
      if (m) q = Number(m[1]);
    }
    if (!Number.isFinite(q)) q = 0;
    if (name === coding) explicit = q;
    else if (name === '*') wildcard = q;
  }
  if (explicit !== null) return explicit;
  return wildcard !== null ? wildcard : 0;
}

function staticCacheControl(filePath) {
  const base = path.basename(filePath).toLowerCase();
  if (/\.html?$/i.test(filePath)) return 'no-cache';
  if (base === 'env.js') return 'no-cache';
  if (env.isProduction && /\.[a-f0-9]{8,12}\.(?:js|mjs|css)$/i.test(base)) return 'public, max-age=31536000, immutable';
  if (/\.(?:png|jpe?g|gif|webp|svg|ico|woff2?|ttf|otf)$/i.test(filePath)) {
    if (env.isProduction && /\.[a-f0-9]{8,12}\.(?:png|jpe?g|gif|webp|svg|ico|woff2?|ttf|otf)$/i.test(base)) {
      return 'public, max-age=31536000, immutable';
    }
    return env.isProduction ? 'public, max-age=604800' : 'no-cache';
  }
  return 'no-cache';
}

function resolvePrecompressedAsset(requestPath) {
  const ext = path.extname(requestPath).toLowerCase();
  if (ext && ext !== '.html') {
    if (!PRECOMPRESSED_EXTS.has(ext)) return null;
    let decoded;
    try {
      decoded = decodeURIComponent(requestPath);
    } catch (_) {
      return null;
    }
    const abs = path.resolve(FRONTEND_DIR, decoded.replace(/^\/+/, ''));
    if (!abs.startsWith(FRONTEND_DIR + path.sep)) return null;
    return PRECOMPRESSED_ASSETS.has(abs) ? abs : null;
  }
  return resolveHtmlFile(requestPath);
}

function servePrecompressed(req, res, next) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  if (req.headers.range) return next();
  if (!PRECOMPRESSED_ASSETS.size) return next();
  const file = resolvePrecompressedAsset(req.path);
  if (!file) return next();
  const entry = PRECOMPRESSED_ASSETS.get(path.resolve(file));
  if (!entry) return next();

  const accept = req.headers['accept-encoding'];
  const brQ = encodingQuality(accept, 'br');
  const gzQ = encodingQuality(accept, 'gzip');
  let encoding = null;
  let target = null;
  let targetSize = 0;
  if (brQ > 0 && entry.br) {
    encoding = 'br';
    target = entry.br;
    targetSize = entry.brSize;
  } else if (gzQ > 0 && entry.gz) {
    encoding = 'gzip';
    target = entry.gz;
    targetSize = entry.gzSize;
  }
  if (!target) {
    res.vary('Accept-Encoding');
    return next();
  }

  // The build writes new sidecar bytes under the same hashed file name, so the
  // sizes cached at boot can go stale. Read the real size from disk, or the
  // browser gets a short Content-Length and cuts the file off.
  try {
    const live = fs.statSync(target);
    targetSize = live.size;
    if (encoding === 'br') entry.brSize = targetSize;
    else entry.gzSize = targetSize;
    // The ETag follows the source file so a rebuilt asset never answers 304
    // with the copy a browser cached before the rebuild.
    const plain = fs.statSync(file);
    entry.mtimeMs = plain.mtimeMs;
    entry.size = plain.size;
  } catch (_) {
    return next();
  }

  res.setHeader('Content-Encoding', encoding);
  res.type(file);
  res.setHeader('Content-Length', targetSize);
  res.setHeader('Cache-Control', staticCacheControl(file));
  res.vary('Accept-Encoding');
  const etag = `W/"${entry.mtimeMs.toString(16)}-${entry.size.toString(16)}-${encoding}"`;
  res.setHeader('ETag', etag);
  if (req.headers['if-none-match'] === etag) {
    res.removeHeader('Content-Encoding');
    res.removeHeader('Content-Length');
    return res.status(304).end();
  }
  if (req.method === 'HEAD') return res.end();

  const stream = fs.createReadStream(target);
  stream.on('error', (error) => {
    if (!res.headersSent) next(error);
    else res.destroy(error);
  });
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}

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
  // A legacy `name.html` link maps to `pages/name.html` instead of a 404.
  if (!direct && requested.endsWith('.html')) {
    const asPageFile = HTML_ROUTES.get(`/pages/${requested}`);
    if (asPageFile) return asPageFile;
  }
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
let maintenanceRefreshing = false;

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
      frameSrc: ["'none'"],
      formAction: ["'self'"],
      scriptSrc: [...scriptSrc],
      scriptSrcAttr: ["'none'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: [
        "'self'",
        'data:',
        'blob:',
        'https://res.cloudinary.com',
        'https://lh3.googleusercontent.com',
        'https://www.google-analytics.com',
        'https://www.googletagmanager.com'
      ],
      fontSrc: ["'self'", 'data:'],
      mediaSrc: ["'self'"],
      manifestSrc: ["'self'"],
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
  if (req.originalUrl?.startsWith('/api/topup/webhook')) return next();

  // No Origin and no Referer. Only a browser page proves where it came from.
  // Browsers send Sec-Fetch-Site on fetch/XHR and on form posts.
  const fetchSite = String(req.get('sec-fetch-site') || '').toLowerCase();
  if (fetchSite === 'cross-site') {
    return next(ApiError.forbidden('ORIGIN_NOT_ALLOWED', 'Cross-site state-changing request blocked'));
  }
  // A cookie write needs that proof. A browser never attaches a Bearer token on
  // its own. Outside production a missing value is accepted, so local scripts
  // and tests still work.
  const cookieWrite = Boolean(req.cookies?.[env.sessionCookie]);
  const hasBearer = /^Bearer\s+/i.test(String(req.get('authorization') || ''));
  const browserProven = fetchSite === 'same-origin' || fetchSite === 'same-site';
  if (env.isProduction && cookieWrite && !hasBearer && !browserProven) {
    return next(ApiError.forbidden('ORIGIN_REQUIRED', 'Origin header required for authenticated requests'));
  }
  return next();
}

function createApp() {
  const app = express();

  app.set('trust proxy', env.trustProxy);
  app.disable('x-powered-by');

  app.set('etag', 'weak');
  app.set('json spaces', 0);
  app.use(compression());

  app.use(
    helmet({
      contentSecurityPolicy: contentSecurityPolicy(),
      crossOriginEmbedderPolicy: false,
      crossOriginResourcePolicy: { policy: 'cross-origin' },
      frameguard: { action: 'deny' },
      referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
      strictTransportSecurity: { maxAge: 31536000, includeSubDomains: true, preload: true }
    })
  );

  app.use((req, res, next) => {
    res.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), bluetooth=(), serial=(), browsing-topics=()');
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

  function refreshMaintenanceState() {
    if (maintenanceRefreshing) return;
    maintenanceRefreshing = true;
    Promise.resolve()
      .then(() => admin
        .from('app_settings')
        .select('value')
        .eq('key', 'maintenance')
        .maybeSingle())
      .then(({ data }) => {
        maintenanceCache = {
          at: Date.now(),
          payload: {
            maintenance: Boolean(data?.value?.enabled),
            message: data?.value?.message || '',
            ends_at: data?.value?.ends_at || null
          }
        };
      })
      .catch(() => {})
      .finally(() => { maintenanceRefreshing = false; });
  }

  async function getMaintenanceState() {
    if (maintenanceCache) {
      // Serve the cached value immediately and refresh in the background. A
      // slow database must never delay HTML or API responses on the hot path.
      if (Date.now() - maintenanceCache.at >= MAINTENANCE_CACHE_MS) refreshMaintenanceState();
      return maintenanceCache.payload;
    }
    // First request after boot: do not wait on the database. Warm the cache in
    // the background and assume normal operation for this one request.
    refreshMaintenanceState();
    return { maintenance: false, message: '', ends_at: null };
  }

  // Warm the maintenance cache at boot so the first visitor does not pay for it.
  refreshMaintenanceState();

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

    app.use(servePrecompressed);

    app.use(
      express.static(FRONTEND_DIR, {
        extensions: ['html'],
        index: 'index.html',
        maxAge: 0,
        immutable: false,
        setHeaders(res, filePath) {
          res.setHeader('Cache-Control', staticCacheControl(filePath));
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
      if (!file) {
        if (req.path === '/admin' || req.path.startsWith('/admin/')) {
          const adminIndex = HTML_ROUTES.get('/admin/index.html');
          if (adminIndex) {
            res.setHeader('Cache-Control', 'no-cache');
            return res.sendFile(adminIndex);
          }
        }
        res.setHeader('Cache-Control', 'no-cache');
        const notFoundFile = HTML_ROUTES.get('/404.html') || path.join(FRONTEND_DIR, '404.html');
        return res.status(404).sendFile(notFoundFile, (error) => {
          if (error) return res.status(404).send('Not found');
        });
      }
      res.setHeader('Cache-Control', 'no-cache');
      return res.sendFile(file, (error) => {
        if (error) {
          if (error.code === 'ENOENT') return res.status(404).send('Not found');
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
