'use strict';

const jwt = require('jsonwebtoken');
const env = require('../config/env');
const { ApiError } = require('./ApiError');

const ALGORITHM = 'HS256';

function sign(payload, expiresIn) {
  return jwt.sign(payload, env.jwtSecret, { expiresIn, algorithm: ALGORITHM });
}

function verify(token) {
  try {
    return jwt.verify(token, env.jwtSecret, { algorithms: [ALGORITHM] });
  } catch (error) {
    if (error.name === 'TokenExpiredError') {
      throw new ApiError(401, 'TOKEN_EXPIRED', 'Your session has expired');
    }
    throw new ApiError(401, 'INVALID_TOKEN', 'Invalid session');
  }
}

function decode(token) {
  return jwt.decode(token);
}

function signSession(user) {
  return sign(
    {
      sub: String(user.id),
      auth: user.auth_user_id,
      username: user.username,
      admin: Boolean(user.is_admin),
      purpose: 'session'
    },
    `${env.sessionDays}d`
  );
}

/**
 * A support-only credential. It can reach the support endpoints and nothing
 * else, so a banned player can contact the team without a normal session.
 */
function signSupportToken(user) {
  return sign({ sub: String(user.id), purpose: 'support' }, '2h');
}

function signSignupToken({ authUserId, email, username, returnTo }) {
  const payload = { authUserId, email, username, purpose: 'signup' };
  if (returnTo) payload.returnTo = returnTo;
  return sign(payload, '24h');
}

function verifySignupToken(token) {
  const payload = verify(token);
  if (payload.purpose !== 'signup') throw new ApiError(401, 'INVALID_TOKEN', 'Invalid verification token');
  return payload;
}

module.exports = { sign, verify, decode, signSession, signSupportToken, signSignupToken, verifySignupToken };
