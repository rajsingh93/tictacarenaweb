'use strict';

const env = require('../config/env');

const TRUSTED_HOSTS = new Set([
  'tictacarena.in',
  'www.tictacarena.in',
  'tictacarena.netlify.app',
  'tictacarenaweb.onrender.com'
]);

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

function normalize(origin) {
  return String(origin || '').trim().replace(/\/$/, '');
}

function trustedHost(origin) {
  try {
    const url = new URL(origin);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return false;
    const host = url.hostname.toLowerCase();
    if (TRUSTED_HOSTS.has(host)) return true;
    if (!LOOPBACK_HOSTS.has(host)) return false;
    if (!env.isProduction) return true;
    // In production a loopback origin is only trusted when it points at this
    // very server (the local preview), never at some other local application.
    const port = url.port || (url.protocol === 'https:' ? '443' : '80');
    return port === String(env.port);
  } catch (_) {
    return false;
  }
}

function originAllowed(origin) {
  if (!origin) return true;
  const value = normalize(origin);
  if (value === normalize(env.siteUrl)) return true;
  if (env.corsOrigins.includes(value)) return true;
  if (trustedHost(value)) return true;
  return false;
}

module.exports = { originAllowed, trustedHost, TRUSTED_HOSTS };
