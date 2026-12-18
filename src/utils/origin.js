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
    // Production browser origins must use HTTPS. Local development keeps HTTP.
    if (env.isProduction && url.protocol !== 'https:') return false;
    const host = url.hostname.toLowerCase();
    if (TRUSTED_HOSTS.has(host)) return true;
    if (!LOOPBACK_HOSTS.has(host)) return false;
    // Loopback origins are a local-development affordance only; a production
    // process never trusts them. Add an explicit CORS origin instead.
    return !env.isProduction;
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
