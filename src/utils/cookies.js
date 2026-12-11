'use strict';

const env = require('../config/env');

function isSecureRequest(req) {
  if (!req) return env.cookieSecure;
  const forwarded = String(req.headers?.['x-forwarded-proto'] || '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  const isHttps = req.secure || forwarded === 'https';
  if (isHttps) return true;
  return env.cookieSecure;
}

function cookieOptions(maxAgeMs, req) {
  const secure = isSecureRequest(req);
  return {
    httpOnly: true,
    secure,
    sameSite: secure ? env.cookieSameSite : 'lax',
    path: '/',
    maxAge: maxAgeMs
  };
}

function setSessionCookie(res, token, req) {
  res.cookie(env.sessionCookie, token, cookieOptions(env.sessionDays * 24 * 60 * 60 * 1000, req));
}

function clearSessionCookie(res, req) {
  const secure = isSecureRequest(req);
  res.clearCookie(env.sessionCookie, {
    httpOnly: true,
    secure,
    sameSite: secure ? env.cookieSameSite : 'lax',
    path: '/'
  });
}

function clearOAuthVerifierCookie(res, req) {
  const secure = isSecureRequest(req);
  res.clearCookie('tta_oauth_verifier', {
    httpOnly: true,
    secure,
    sameSite: secure ? env.cookieSameSite : 'lax',
    path: '/'
  });
}

function setNamedCookie(res, name, value, maxAgeMs, req) {
  res.cookie(name, value, cookieOptions(maxAgeMs, req));
}

function clearNamedCookie(res, name, req) {
  const secure = isSecureRequest(req);
  res.clearCookie(name, {
    httpOnly: true,
    secure,
    sameSite: secure ? env.cookieSameSite : 'lax',
    path: '/'
  });
}

module.exports = {
  isSecureRequest,
  cookieOptions,
  setSessionCookie,
  clearSessionCookie,
  clearOAuthVerifierCookie,
  setNamedCookie,
  clearNamedCookie
};
