'use strict';

const crypto = require('crypto');
const env = require('../config/env');
const { admin, one, many, count } = require('../utils/db');
const { ApiError } = require('../utils/ApiError');
const { verify, sign, signSession } = require('../utils/jwt');
const { sessionTokenFromRequest } = require('../middleware/auth');
const { cleanText, cleanMultiline } = require('../utils/sanitize');
const { normalizeIp, ipMatchesAllowlist, validateAllowlistEntry } = require('../utils/ip');
const { encrypt, decrypt, sha256, safeEqual } = require('../utils/secretBox');
const totp = require('../utils/totp');
const permissions = require('../config/permissions');
const authService = require('./auth.service');
const userService = require('./user.service');
const audit = require('./audit.service');
const loginGuard = require('../utils/loginGuard');

const ACCESS_TTL_MS = 15_000;
const SESSION_TTL_MS = 10_000;
const CHALLENGE_TTL_MS = 10 * 60 * 1000;
const ACCESS_CACHE = new Map();
const SESSION_CACHE = new Map();
const CONSUMED_2FA_NONCES = new Map();

const PUBLIC_ADMIN_USER_COLUMNS =
  'id, auth_user_id, username, email, avatar_url, avatar_emoji, is_admin, is_banned, is_bot, email_verified, is_anonymous, level, rank_title, created_at';
const SECURITY_COLUMNS =
  'user_id, role, permissions, is_active, require_2fa, totp_enabled, ip_allowlist, last_2fa_at, created_at, updated_at';
const SESSION_COLUMNS =
  'id, user_id, ip, user_agent, created_at, last_seen_at, expires_at, two_factor_verified, revoked_at, revoked_by, revoke_reason';
const LOGIN_COLUMNS =
  'id, user_id, email, ip, user_agent, success, reason, risk_level, risk_reasons, created_at';

function trimCache(cache, max) {
  while (cache.size > max) cache.delete(cache.keys().next().value);
}

function invalidateAccess(userId) {
  if (userId) ACCESS_CACHE.delete(Number(userId));
  else ACCESS_CACHE.clear();
}

function invalidateSession(token) {
  if (!token) return SESSION_CACHE.clear();
  SESSION_CACHE.delete(sha256(token));
}

function isOwnerEmail(userOrEmail) {
  const email = String(typeof userOrEmail === 'string' ? userOrEmail : userOrEmail?.email || '')
    .trim()
    .toLowerCase();
  return Boolean(email) && env.adminEmails.includes(email);
}

function requestIp(req) {
  return normalizeIp(req?.ip || req?.socket?.remoteAddress || '') || null;
}

function userAgent(req) {
  return String(req?.get?.('user-agent') || req?.headers?.['user-agent'] || '').slice(0, 500) || null;
}

function surfaceSecurity(row) {
  if (!row) {
    return {
      is_active: false,
      require_2fa: false,
      totp_enabled: false,
      ip_allowlist: [],
      last_2fa_at: null
    };
  }
  return {
    is_active: Boolean(row.is_active),
    require_2fa: Boolean(row.require_2fa),
    totp_enabled: Boolean(row.totp_enabled),
    ip_allowlist: Array.isArray(row.ip_allowlist) ? row.ip_allowlist : [],
    last_2fa_at: row.last_2fa_at || null,
    updated_at: row.updated_at || null
  };
}

async function securityRow(userId) {
  return one(
    admin.from('admin_security').select(`${SECURITY_COLUMNS}, recovery_codes, totp_secret, totp_pending_secret`).eq('user_id', userId).maybeSingle(),
    'Could not load administrator security'
  );
}

async function loadUserById(userId) {
  const user = await one(
    admin.from('users').select(PUBLIC_ADMIN_USER_COLUMNS).eq('id', userId).maybeSingle(),
    'Could not load that account'
  );
  if (!user) throw ApiError.unauthorized('SESSION_USER_MISSING', 'Account no longer exists');
  return user;
}

async function getAccess(user, { refresh = false } = {}) {
  if (!user?.id || user.is_anonymous === true || user.email_verified !== true) return null;
  const id = Number(user.id);
  if (!refresh) {
    const cached = ACCESS_CACHE.get(id);
    if (cached && cached.expires > Date.now()) return cached.value;
  }

  let row = null;
  let readFailed = false;
  try {
    row = await securityRow(id);
  } catch (error) {
    readFailed = true;
  }

  // A failed security read is not "no row", so fail closed.
  if (readFailed) return null;

  // Access comes from the owner list or from the admin_security row only.
  // The plain users.is_admin flag is not enough to grant a role.
  const owner = isOwnerEmail(user);
  const role = owner
    ? 'super_admin'
    : row?.is_active && permissions.isKnownRole(row.role)
      ? row.role
      : null;

  if (!role) {
    const value = null;
    ACCESS_CACHE.set(id, { value, expires: Date.now() + ACCESS_TTL_MS });
    return value;
  }

  const effective = permissions.effectivePermissions(role, row?.permissions || {});
  const value = {
    user_id: id,
    role,
    role_label: permissions.ROLES[role].label,
    is_owner: owner,
    is_super_admin: role === 'super_admin',
    permissions: effective,
    permission_overrides: row?.permissions || {},
    security: surfaceSecurity(row),
    totp_enabled: Boolean(row?.totp_enabled),
    ip_allowlist: Array.isArray(row?.ip_allowlist) ? row.ip_allowlist : []
  };
  ACCESS_CACHE.set(id, { value, expires: Date.now() + ACCESS_TTL_MS });
  trimCache(ACCESS_CACHE, 1000);
  return value;
}

function hasPermission(access, permission) {
  return permissions.hasPermission(access?.permissions, permission);
}

async function requireAdminAccess(req, res, next) {
  try {
    if (!req.user) throw ApiError.unauthorized('NO_SESSION', 'Please sign in to continue');
    const access = await getAccess(req.user);
    if (!access) {
      throw ApiError.forbidden(
        'ADMIN_ACCESS_REQUIRED',
        'This account does not have administrator access'
      );
    }
    if (access.ip_allowlist.length && !ipMatchesAllowlist(requestIp(req), access.ip_allowlist)) {
      throw ApiError.forbidden(
        'ADMIN_IP_RESTRICTED',
        'This administrator account is restricted to approved networks'
      );
    }
    req.adminAccess = access;
    req.user.role = access.role;
    req.user.is_admin = true;
    next();
  } catch (error) {
    next(error);
  }
}

function requirePermission(...required) {
  const wanted = required.flat();
  return function permissionMiddleware(req, res, next) {
    if (!req.adminAccess) {
      return next(ApiError.unauthorized('NO_SESSION', 'Please sign in to continue'));
    }
    const allowed = wanted.some((permission) => hasPermission(req.adminAccess, permission));
    if (!allowed) {
      return next(
        ApiError.forbidden(
          'ADMIN_PERMISSION_REQUIRED',
          'You do not have permission to perform this action',
          { permission: wanted.join('|') }
        )
      );
    }
    next();
  };
}

async function recordSession(user, token, req, { twoFactorVerified = false } = {}) {
  const payload = verify(token);
  const hash = sha256(token);
  const expiresAt = new Date(Number(payload.exp) * 1000 || Date.now() + env.sessionDays * 86400000);
  const { data, error } = await admin
    .from('admin_sessions')
    .insert({
      user_id: user.id,
      token_hash: hash,
      ip: requestIp(req),
      user_agent: userAgent(req),
      expires_at: expiresAt.toISOString(),
      two_factor_verified: Boolean(twoFactorVerified)
    })
    .select(SESSION_COLUMNS)
    .single();

  if (error && error.code !== '23505') {
    console.warn('[admin-security] session record failed:', error.message);
  }
  const session = data || null;
  if (session) {
    SESSION_CACHE.set(hash, {
      active: true,
      user_id: user.id,
      two_factor_verified: Boolean(twoFactorVerified),
      expires_at: expiresAt.getTime(),
      checked: Date.now(),
      session
    });
  }
  return session;
}

async function ensureAdminSession(req) {
  const token = sessionTokenFromRequest(req);
  if (!token) throw ApiError.unauthorized('NO_SESSION', 'Please sign in to continue');
  // Old password-only sessions must not keep working once 2FA is required.
  if (req.adminAccess?.security?.require_2fa && !req.adminAccess?.totp_enabled) {
    throw ApiError.unauthorized(
      'ADMIN_2FA_SETUP_REQUIRED',
      'Set up two-factor authentication before using the admin console'
    );
  }
  const hash = sha256(token);
  const cached = SESSION_CACHE.get(hash);
  if (cached && Date.now() - cached.checked < SESSION_TTL_MS) {
    if (!cached.active) throw ApiError.unauthorized('ADMIN_SESSION_REVOKED', 'This administrator session has ended');
    if (cached.expires_at <= Date.now()) {
      throw ApiError.unauthorized('ADMIN_SESSION_EXPIRED', 'This administrator session has expired');
    }
    if (req.adminAccess?.totp_enabled && !cached.two_factor_verified) {
      throw ApiError.unauthorized('ADMIN_2FA_REQUIRED', 'Two-factor authentication is required');
    }
    req.adminSession = cached.session;
    return cached.session;
  }

  const row = await one(
    admin.from('admin_sessions').select(SESSION_COLUMNS).eq('token_hash', hash).maybeSingle(),
    'Could not verify this administrator session'
  );

  if (!row) {
    const payload = verify(token);
    const verified = !req.adminAccess?.totp_enabled;
    const { data } = await admin
      .from('admin_sessions')
      .insert({
        user_id: req.user.id,
        token_hash: hash,
        ip: requestIp(req),
        user_agent: userAgent(req),
        expires_at: new Date(Number(payload.exp) * 1000).toISOString(),
        two_factor_verified: verified
      })
      .select(SESSION_COLUMNS)
      .single();
    if (data) {
      SESSION_CACHE.set(hash, {
        active: true,
        user_id: req.user.id,
        two_factor_verified: verified,
        expires_at: new Date(data.expires_at).getTime(),
        checked: Date.now(),
        session: data
      });
      req.adminSession = data;
      if (!verified) {
        throw ApiError.unauthorized('ADMIN_2FA_REQUIRED', 'Two-factor authentication is required');
      }
      return data;
    }
    throw ApiError.unauthorized('ADMIN_SESSION_MISSING', 'Please sign in to the admin console again');
  }

  const active = !row.revoked_at && new Date(row.expires_at).getTime() > Date.now();
  SESSION_CACHE.set(hash, {
    active,
    user_id: row.user_id,
    two_factor_verified: Boolean(row.two_factor_verified),
    expires_at: new Date(row.expires_at).getTime(),
    checked: Date.now(),
    session: row
  });
  trimCache(SESSION_CACHE, 2000);

  if (!active) {
    throw ApiError.unauthorized(
      row.revoked_at ? 'ADMIN_SESSION_REVOKED' : 'ADMIN_SESSION_EXPIRED',
      row.revoked_at ? 'This administrator session was revoked' : 'This administrator session has expired'
    );
  }
  if (req.adminAccess?.totp_enabled && !row.two_factor_verified) {
    throw ApiError.unauthorized('ADMIN_2FA_REQUIRED', 'Two-factor authentication is required');
  }

  if (Date.now() - new Date(row.last_seen_at).getTime() > 60_000) {
    admin
      .from('admin_sessions')
      .update({ last_seen_at: new Date().toISOString() })
      .eq('id', row.id)
      .then(() => {})
      .catch(() => {});
  }

  req.adminSession = row;
  return row;
}

async function requireAdminSession(req, res, next) {
  try {
    await ensureAdminSession(req);
    next();
  } catch (error) {
    next(error);
  }
}

async function markCurrentSessionVerified(req, userId, { revokeOthers = false } = {}) {
  const token = sessionTokenFromRequest(req);
  if (!token) return;
  const hash = sha256(token);
  const { data: verifiedRow } = await admin
    .from('admin_sessions')
    .update({ two_factor_verified: true })
    .eq('token_hash', hash)
    .eq('user_id', userId)
    .select(SESSION_COLUMNS)
    .maybeSingle();

  if (revokeOthers) {
    await admin
      .from('admin_sessions')
      .update({
        revoked_at: new Date().toISOString(),
        revoked_by: userId,
        revoke_reason: 'Two-factor authentication was enabled'
      })
      .eq('user_id', userId)
            .neq('token_hash', hash)
      .is('revoked_at', null);
  }

  // Keep the cache entry, marked verified. Enabling 2FA turns on the 2FA gate
  // at the same moment, so a missing or stale entry made the next request fail
  // with ADMIN_2FA_REQUIRED (401) and the console signed the admin out before
  // the recovery codes were shown.
  if (verifiedRow) {
    SESSION_CACHE.set(hash, {
      active: !verifiedRow.revoked_at && new Date(verifiedRow.expires_at).getTime() > Date.now(),
      user_id: verifiedRow.user_id,
      two_factor_verified: true,
      expires_at: new Date(verifiedRow.expires_at).getTime(),
      checked: Date.now(),
      session: verifiedRow
    });
  } else {
    invalidateSession(token);
  }
}

async function listSessions(userId, { limit = 30 } = {}) {
  return many(
    admin
      .from('admin_sessions')
      .select(SESSION_COLUMNS)
      .eq('user_id', userId)
      .order('created_at', { ascending: false })
      .limit(Math.min(Math.max(Number(limit) || 30, 1), 100)),
    'Could not load administrator sessions'
  );
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function revokeSession(actor, sessionId, req) {
  const cleanSessionId = String(sessionId || '').trim();
  if (!UUID_RE.test(cleanSessionId)) {
    throw ApiError.badRequest('INVALID_SESSION_ID', 'Invalid administrator session identifier');
  }
  const session = await one(
    admin.from('admin_sessions').select(SESSION_COLUMNS).eq('id', cleanSessionId).maybeSingle(),
    'Could not load that session'
  );
  if (!session) throw ApiError.notFound('SESSION_NOT_FOUND', 'Session not found');
  if (session.user_id !== actor.user_id && !hasPermission(actor, 'security.manage')) {
    throw ApiError.forbidden('SESSION_NOT_YOURS', 'You cannot revoke another administrator session');
  }
  if (session.revoked_at) return { message: 'Session was already revoked' };

  await one(
    admin
      .from('admin_sessions')
      .update({
        revoked_at: new Date().toISOString(),
        revoked_by: actor.user_id,
        revoke_reason: 'Revoked from the admin console'
      })
      .eq('id', session.id)
      .select('id')
      .single(),
    'Could not revoke that session'
  );
  SESSION_CACHE.clear();
  await audit.record(actor.user || { id: actor.user_id }, 'security.session.revoke', {
    targetType: 'admin_session',
    targetId: session.id,
    details: { user_id: session.user_id, ip: session.ip },
    req
  });
  return { message: 'Session revoked' };
}

async function revokeCurrentSession(actor, req) {
  const token = sessionTokenFromRequest(req);
  if (!token) return { revoked: false };
  const hash = sha256(token);
  const row = await one(
    admin
      .from('admin_sessions')
      .update({
        revoked_at: new Date().toISOString(),
        revoked_by: actor?.user_id || actor?.id || null,
        revoke_reason: 'Signed out of the admin console'
      })
      .eq('token_hash', hash)
      .is('revoked_at', null)
      .select('id')
      .maybeSingle(),
    'Could not end this administrator session'
  );
  invalidateSession(token);
  if (row) {
    await audit.record(actor?.user || { id: actor?.user_id || actor?.id }, 'security.session.logout', {
      targetType: 'admin_session',
      targetId: row.id,
      req
    });
  }
  return { revoked: Boolean(row) };
}

async function revokeAllSessions(actor, targetUserId, req, { includeCurrent = false } = {}) {
  const userId = Number(targetUserId || actor.user_id);
  const currentToken = sessionTokenFromRequest(req);
  const currentHash = currentToken ? sha256(currentToken) : null;

  let query = admin
    .from('admin_sessions')
    .update({
      revoked_at: new Date().toISOString(),
      revoked_by: actor.user_id,
      revoke_reason: includeCurrent ? 'All sessions revoked' : 'Other sessions revoked'
    })
    .eq('user_id', userId)
    .is('revoked_at', null);
  if (!includeCurrent && currentHash) query = query.neq('token_hash', currentHash);
  const rows = await many(query.select('id'), 'Could not revoke sessions');

  if (includeCurrent) {
    await admin
      .from('users')
      .update({ session_invalid_before: new Date().toISOString() })
      .eq('id', userId);
    require('../middleware/auth').invalidateUserCache(userId);
  }

  SESSION_CACHE.clear();
  await audit.record(actor.user || { id: actor.user_id }, 'security.sessions.revoke_all', {
    targetType: 'user',
    targetId: userId,
    details: { revoked: rows.length, includeCurrent },
    req
  });
  return { message: `Revoked ${rows.length} session${rows.length === 1 ? '' : 's'}`, revoked: rows.length };
}

async function recordLoginEvent({
  user = null,
  email = '',
  req = null,
  success = false,
  reason = null,
  risk = null
} = {}) {
  try {
    await admin.from('admin_login_events').insert({
      user_id: user?.id || null,
      email: cleanText(email || user?.email, 254),
      ip: requestIp(req),
      user_agent: userAgent(req),
      success: Boolean(success),
      reason: reason ? cleanText(reason, 120) : null,
      risk_level: risk?.level || 'low',
      risk_reasons: risk?.reasons || []
    });
  } catch (error) {
    console.warn('[admin-security] login event write failed:', error.message);
  }
}

async function assessRisk({ user = null, email = '', req = null }) {
  const reasons = [];
  let level = 'low';
  const ip = requestIp(req);
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

  const [emailFailures, ipFailures, knownIps] = await Promise.all([
    email
      ? count(
          admin
            .from('admin_login_events')
            .select('id', { count: 'exact', head: true })
            .eq('email', String(email).toLowerCase())
            .eq('success', false)
            .gte('created_at', since)
        ).catch(() => 0)
      : Promise.resolve(0),
    ip
      ? count(
          admin
            .from('admin_login_events')
            .select('id', { count: 'exact', head: true })
            .eq('ip', ip)
            .eq('success', false)
            .gte('created_at', since)
        ).catch(() => 0)
      : Promise.resolve(0),
    user
      ? many(
          admin
            .from('admin_login_events')
            .select('ip')
            .eq('user_id', user.id)
            .eq('success', true)
            .not('ip', 'is', null)
            .order('created_at', { ascending: false })
            .limit(50)
        ).catch(() => [])
      : Promise.resolve([])
  ]);

  if (emailFailures >= 5 || ipFailures >= 8) {
    level = 'high';
    reasons.push('Repeated failed sign-in attempts in the last 24 hours');
  } else if (emailFailures >= 2 || ipFailures >= 3) {
    level = 'medium';
    reasons.push('Recent failed sign-in attempts');
  }

  if (user && knownIps.length) {
    const seen = new Set(knownIps.map((row) => normalizeIp(row.ip)));
    if (ip && !seen.has(ip)) {
      if (level === 'low') level = 'medium';
      reasons.push('Successful sign-in from a new network');
    }
  }

  return { level, reasons };
}

function publicAdminUser(user, access, security = null, equippedAvatar = null) {
  return {
    id: user.id,
    username: user.username,
    email: user.email,
    avatar_url: user.avatar_url,
    avatar_emoji: user.avatar_emoji,
    equipped_avatar_url: equippedAvatar?.image_url || null,
    equipped_avatar_emoji: equippedAvatar?.emoji || null,
    role: access.role,
    role_label: access.role_label,
    is_owner: access.is_owner,
    permissions: access.permissions,
    legacy_permissions: permissions.legacyPermissions(access.permissions),
    security: surfaceSecurity(security || { ...access.security, is_active: true })
  };
}

function challengeToken(user, purpose = 'admin_2fa') {
  return sign(
    {
      sub: String(user.id),
      purpose,
      nonce: crypto.randomBytes(12).toString('hex')
    },
    '10m'
  );
}

async function assertIpAllowed(user, req) {
  const row = await securityRow(user.id);
  const allowlist = Array.isArray(row?.ip_allowlist) ? row.ip_allowlist : [];
  if (allowlist.length && !ipMatchesAllowlist(requestIp(req), allowlist)) {
    await recordLoginEvent({
      user,
      req,
      success: false,
      reason: 'IP_RESTRICTED',
      risk: { level: 'high', reasons: ['Sign-in blocked by IP allowlist'] }
    });
    throw ApiError.forbidden(
      'ADMIN_IP_RESTRICTED',
      'This administrator account is restricted to approved networks'
    );
  }
  return row;
}

async function issueLogin(user, req, access, security, { twoFactorVerified = true } = {}) {
  const token = signSession(user);
  await recordSession(user, token, req, {
    twoFactorVerified: twoFactorVerified || !security?.totp_enabled
  });
  invalidateAccess(user.id);
  const risk = await assessRisk({ user, email: user.email, req });
  await recordLoginEvent({
    user,
    req,
    success: true,
    reason: security?.totp_enabled ? 'PASSWORD_AND_2FA' : 'PASSWORD_ONLY',
    risk
  });
  return {
    verified: true,
    requires2fa: false,
    user: publicAdminUser(user, access, security, null),
    sessionToken: token,
    risk
  };
}

async function login({ email, password, req }) {
  let result;
  try {
    result = await authService.login({ email, password });
  } catch (error) {
    await recordLoginEvent({
      email,
      req,
      success: false,
      reason: error.code || 'INVALID_CREDENTIALS',
      risk: await assessRisk({ email, req })
    });
    throw error;
  }

  if (!result?.verified) {
    await recordLoginEvent({
      email,
      req,
      success: false,
      reason: 'EMAIL_UNVERIFIED'
    });
    return result;
  }

  const user = await loadUserById(result.user.id);
  // Admin sign-in follows the same ban gate as the player app.
  require('./ban.service').assertNotBanned(user);
  const access = await getAccess(user, { refresh: true });
  if (!access) {
    await recordLoginEvent({
      user,
      req,
      success: false,
      reason: 'ADMIN_ACCESS_REQUIRED',
      risk: await assessRisk({ user, email: user.email, req })
    });
    throw ApiError.forbidden(
      'ADMIN_ACCESS_REQUIRED',
      'This account does not have administrator access'
    );
  }

  const security = await assertIpAllowed(user, req);
  if (security?.totp_enabled) {
    return {
      verified: true,
      requires2fa: true,
      challengeToken: challengeToken(user),
      user: {
        username: user.username,
        email: user.email,
        avatar_emoji: user.avatar_emoji
      }
    };
  }

  // A required-but-not-yet-enabled account must set up an authenticator before
  // it gets a session. No cookie is issued until the first code is verified.
  if (security?.require_2fa) {
    const secret = totp.generateSecret();
    await admin
      .from('admin_security')
      .update({ totp_pending_secret: encrypt(secret) })
      .eq('user_id', user.id);
    await recordLoginEvent({
      user,
      req,
      success: true,
      reason: '2FA_SETUP_REQUIRED',
      risk: await assessRisk({ user, email: user.email, req })
    });
    return {
      verified: true,
      requires2fa: true,
      requires2faSetup: true,
      challengeToken: challengeToken(user, 'admin_2fa_setup'),
      setup: {
        secret,
        otpauthUrl: totp.otpauthUrl({ secret, email: user.email }),
        issuer: 'TicTacArena Admin'
      },
      user: {
        username: user.username,
        email: user.email,
        avatar_emoji: user.avatar_emoji
      }
    };
  }

  return issueLogin(user, req, access, security);
}

async function verifySecondFactor(security, code) {
  const clean = String(code || '').trim();
  if (!clean) return { ok: false };
  const secret = decrypt(security?.totp_secret);
  if (secret && totp.verify(secret, clean)) return { ok: true, method: 'totp' };

  // Recovery codes are stored hashed without their separator, so "ABCDE-FGHIJ"
  // and "ABCDEFGHIJ" must both verify.
  const recoveryInput = clean.toUpperCase().replace(/[^A-Z0-9]/g, '');
  const hashes = Array.isArray(security?.recovery_codes) ? security.recovery_codes : [];
  const match = hashes.find((hash) => safeEqual(hash, sha256(recoveryInput)));
  if (match) return { ok: true, method: 'recovery', recoveryHash: match };
  return { ok: false };
}

function consume2faNonce(nonce) {
  const now = Date.now();
  for (const [entry, expiresAt] of CONSUMED_2FA_NONCES) {
    if (expiresAt <= now) CONSUMED_2FA_NONCES.delete(entry);
  }
  if (!nonce || CONSUMED_2FA_NONCES.has(nonce)) return false;
  CONSUMED_2FA_NONCES.set(nonce, now + CHALLENGE_TTL_MS);
  trimCache(CONSUMED_2FA_NONCES, 5000);
  return true;
}

async function verifyGuarded2fa(user, security, code, { allowRecovery = true } = {}) {
  const key = `admin_2fa:${user.id}`;
  loginGuard.assertAllowed(key);
  const check = allowRecovery
    ? await verifySecondFactor(security, code)
    : {
        ok: Boolean(
          decrypt(security?.totp_secret) && totp.verify(decrypt(security.totp_secret), code)
        ),
        method: 'totp'
      };
  if (!check.ok) {
    loginGuard.recordFailure(key);
    return check;
  }
  loginGuard.clear(key);
  return check;
}

async function complete2fa({ challengeToken, code, req }) {
  let payload;
  try {
    payload = verify(challengeToken);
  } catch {
    throw ApiError.unauthorized('INVALID_CHALLENGE', 'This verification request has expired');
  }
  const nonce = String(payload.nonce || '');
  if (!['admin_2fa', 'admin_2fa_setup'].includes(payload.purpose) || !nonce || CONSUMED_2FA_NONCES.has(nonce)) {
    throw ApiError.unauthorized('INVALID_CHALLENGE', 'This verification request is invalid or has already been used');
  }

  const user = await loadUserById(Number(payload.sub));
  if (user.is_banned) throw ApiError.forbidden('ACCOUNT_BANNED', 'This account has been banned');
  const access = await getAccess(user, { refresh: true });
  if (!access) throw ApiError.forbidden('ADMIN_ACCESS_REQUIRED', 'Administrator access is required');
  const security = await assertIpAllowed(user, req);
  if (!security?.totp_enabled) {
    // First sign-in of an account where 2FA is required: the code proves the
    // pending authenticator works, then the account is fully enrolled and the
    // first admin session is issued.
    if (security?.require_2fa) {
      const pending = decrypt(security?.totp_pending_secret);
      if (!pending) {
        throw ApiError.badRequest('2FA_SETUP_REQUIRED', 'Start two-factor setup first');
      }
      const key = `admin_2fa:${user.id}`;
      loginGuard.assertAllowed(key);
      if (!totp.verify(pending, code)) {
        loginGuard.recordFailure(key);
        const risk = await assessRisk({ user, email: user.email, req });
        await recordLoginEvent({
          user,
          req,
          success: false,
          reason: 'INVALID_2FA',
          risk: { level: 'high', reasons: [...risk.reasons, 'Invalid two-factor code'] }
        });
        throw ApiError.unauthorized('INVALID_2FA', 'That authentication code is not valid');
      }
      loginGuard.clear(key);
      if (!consume2faNonce(nonce)) {
        throw ApiError.unauthorized('INVALID_CHALLENGE', 'This verification request has already been used');
      }
      const recoveryCodes = totp.generateRecoveryCodes();
      const hashes = recoveryCodes.map((entry) => sha256(entry.replace(/-/g, '')));
      const enabledAt = new Date().toISOString();
      await admin
        .from('admin_security')
        .update({
          totp_secret: encrypt(pending),
          totp_pending_secret: null,
          totp_enabled: true,
          require_2fa: true,
          recovery_codes: hashes,
          last_2fa_at: enabledAt
        })
        .eq('user_id', user.id);
      invalidateAccess(user.id);
      require('../middleware/auth').invalidateUserCache(user.id);
      await audit.record(user, 'security.2fa.enable', {
        targetType: 'user',
        targetId: user.id,
        req
      });
      const nextAccess = (await getAccess(user, { refresh: true })) || access;
      const nextSecurity = { ...security, ...{ totp_enabled: true, totp_secret: encrypt(pending), totp_pending_secret: null, last_2fa_at: enabledAt } };
      const result = await issueLogin(user, req, nextAccess, nextSecurity, { twoFactorVerified: true });
      return { ...result, recoveryCodes };
    }
    consume2faNonce(nonce);
    return issueLogin(user, req, access, security);
  }

  const check = await verifyGuarded2fa(user, security, code, { allowRecovery: true });
  if (!check.ok) {
    const risk = await assessRisk({ user, email: user.email, req });
    await recordLoginEvent({
      user,
      req,
      success: false,
      reason: 'INVALID_2FA',
      risk: { level: 'high', reasons: [...risk.reasons, 'Invalid two-factor code'] }
    });
    throw ApiError.unauthorized('INVALID_2FA', 'That authentication code is not valid');
  }
  if (!consume2faNonce(nonce)) {
    throw ApiError.unauthorized('INVALID_CHALLENGE', 'This verification request has already been used');
  }

  const updates = { last_2fa_at: new Date().toISOString() };
  if (check.method === 'recovery') {
    updates.recovery_codes = security.recovery_codes.filter((hash) => hash !== check.recoveryHash);
  }
  await admin.from('admin_security').update(updates).eq('user_id', user.id);
  invalidateAccess(user.id);
  const nextSecurity = { ...security, ...updates };
  return issueLogin(user, req, access, nextSecurity, { twoFactorVerified: true });
}

async function ensureSecurityRow(user, access) {
  let row = await securityRow(user.id);
  if (row) return row;
  row = await one(
    admin
      .from('admin_security')
      .insert({
        user_id: user.id,
        role: access?.role && access.role !== 'player' ? access.role : 'admin',
        permissions: {},
        is_active: true
      })
      .select(`${SECURITY_COLUMNS}, recovery_codes, totp_secret, totp_pending_secret`)
      .single(),
    'Could not prepare administrator security'
  );
  invalidateAccess(user.id);
  return row;
}

async function start2fa(user, access) {
  const row = await ensureSecurityRow(user, access);
  if (row.totp_enabled) {
    throw ApiError.conflict('2FA_ALREADY_ENABLED', 'Two-factor authentication is already enabled');
  }
  const secret = totp.generateSecret();
  await admin
    .from('admin_security')
    .update({ totp_pending_secret: encrypt(secret) })
    .eq('user_id', user.id);
  return {
    secret,
    otpauthUrl: totp.otpauthUrl({ secret, email: user.email }),
    issuer: 'TicTacArena Admin'
  };
}

async function enable2fa(user, access, code, req) {
  const row = await ensureSecurityRow(user, access);
  if (row.totp_enabled) {
    throw ApiError.conflict('2FA_ALREADY_ENABLED', 'Two-factor authentication is already enabled');
  }
  const pending = decrypt(row.totp_pending_secret);
  if (!pending) {
    throw ApiError.badRequest('2FA_SETUP_REQUIRED', 'Start two-factor setup first');
  }
  if (!totp.verify(pending, code)) {
    throw ApiError.unauthorized('INVALID_2FA', 'That authentication code is not valid');
  }
  const recoveryCodes = totp.generateRecoveryCodes();
  const hashes = recoveryCodes.map((entry) => sha256(entry.replace(/-/g, '')));
  await admin
    .from('admin_security')
    .update({
      totp_secret: encrypt(pending),
      totp_pending_secret: null,
      totp_enabled: true,
      require_2fa: true,
      recovery_codes: hashes,
      last_2fa_at: new Date().toISOString()
    })
    .eq('user_id', user.id);
  invalidateAccess(user.id);
  await markCurrentSessionVerified(req, user.id, { revokeOthers: true });
  await audit.record(user, 'security.2fa.enable', {
    targetType: 'user',
    targetId: user.id,
    req
  });
  return {
    enabled: true,
    recoveryCodes,
    message: 'Two-factor authentication is enabled. Store the recovery codes somewhere safe.'
  };
}

async function disable2fa(user, access, code, req) {
  const row = await securityRow(user.id);
  if (!row?.totp_enabled) {
    throw ApiError.badRequest('2FA_NOT_ENABLED', 'Two-factor authentication is not enabled');
  }
  const check = await verifyGuarded2fa(user, row, code, { allowRecovery: true });
  if (!check.ok) throw ApiError.unauthorized('INVALID_2FA', 'That authentication code is not valid');
  await admin
    .from('admin_security')
    .update({
      totp_enabled: false,
      require_2fa: false,
      totp_secret: null,
      totp_pending_secret: null,
      recovery_codes: []
    })
    .eq('user_id', user.id);
  invalidateAccess(user.id);
  await markCurrentSessionVerified(req, user.id);
  await audit.record(user, 'security.2fa.disable', {
    targetType: 'user',
    targetId: user.id,
    req
  });
  return { enabled: false, message: 'Two-factor authentication is disabled' };
}

async function regenerateRecoveryCodes(user, access, code, req) {
  const row = await securityRow(user.id);
  if (!row?.totp_enabled) throw ApiError.badRequest('2FA_NOT_ENABLED', 'Two-factor authentication is not enabled');
  const check = await verifyGuarded2fa(user, row, code, { allowRecovery: false });
  if (!check.ok) {
    throw ApiError.unauthorized('INVALID_2FA', 'That authentication code is not valid');
  }
  const recoveryCodes = totp.generateRecoveryCodes();
  await admin
    .from('admin_security')
    .update({ recovery_codes: recoveryCodes.map((entry) => sha256(entry.replace(/-/g, ''))) })
    .eq('user_id', user.id);
  await audit.record(user, 'security.2fa.recovery_codes', {
    targetType: 'user',
    targetId: user.id,
    req
  });
  return { recoveryCodes, message: 'New recovery codes generated' };
}

function sanitizeOverrides(input) {
  const result = {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) return result;
  for (const [permission, value] of Object.entries(input)) {
    if (!permissions.isKnownPermission(permission)) continue;
    if (typeof value === 'boolean') result[permission] = value;
  }
  return result;
}

async function setRole(actor, targetId, role, overrides = {}, req) {
  if (!hasPermission(actor, 'users.roles')) {
    throw ApiError.forbidden('ADMIN_PERMISSION_REQUIRED', 'You cannot manage administrator roles');
  }
  const target = await loadUserById(Number(targetId));
  if (String(target.id) === String(actor.user_id)) {
    throw ApiError.badRequest('CANNOT_CHANGE_OWN_ROLE', 'You cannot change your own administrator role');
  }
  if (target.is_bot) throw ApiError.badRequest('BOT_ACCOUNT', 'Bot accounts cannot be administrators');
  if (isOwnerEmail(target)) {
    throw ApiError.forbidden('OWNER_PROTECTED', 'The site owner account cannot be changed here');
  }

  const targetAccess = await getAccess(target, { refresh: true });
  if (!permissions.canManageRole(actor.role, role === 'player' ? 'admin' : role, { isOwner: actor.is_owner })) {
    throw ApiError.forbidden('ROLE_ESCALATION_BLOCKED', 'You cannot grant that role');
  }
  if (targetAccess?.role === 'super_admin' && !actor.is_owner) {
    throw ApiError.forbidden('ROLE_ESCALATION_BLOCKED', 'Only the owner can change a super admin');
  }

  if (role === 'player') {
    const previousSecurity = await securityRow(target.id).catch(() => null);
    const { error: revokeError } = await admin
      .from('admin_security')
      .update({ is_active: false })
      .eq('user_id', target.id);
    if (revokeError) throw new ApiError(502, 'DATABASE_ERROR', 'Could not update the administrator role');
    const { error: flagError } = await admin
      .from('users')
      .update({ is_admin: false, last_admin_action_at: new Date().toISOString() })
      .eq('id', target.id);
    if (flagError) {
      if (previousSecurity) {
        await admin.from('admin_security').update({ is_active: previousSecurity.is_active }).eq('user_id', target.id);
      }
      throw new ApiError(502, 'DATABASE_ERROR', 'Could not update the administrator role');
    }
    invalidateAccess(target.id);
    require('../middleware/auth').invalidateUserCache(target.id);
    await audit.record(actor.user || { id: actor.user_id, username: actor.username }, 'security.role.revoke', {
      targetType: 'user',
      targetId: target.id,
      details: { previous_role: targetAccess?.role || null },
      req
    });
    return { message: `${target.username} no longer has administrator access`, role: 'player' };
  }

  if (!permissions.isKnownRole(role)) {
    throw ApiError.badRequest('INVALID_ROLE', 'Choose a valid administrator role');
  }

  const cleanOverrides = sanitizeOverrides(overrides);
  const previousSecurity = await securityRow(target.id).catch(() => null);
  const { error } = await admin
    .from('admin_security')
    .upsert(
      {
        user_id: target.id,
        role,
        permissions: cleanOverrides,
        is_active: true
      },
      { onConflict: 'user_id' }
    );
  if (error) throw new ApiError(502, 'DATABASE_ERROR', 'Could not update the administrator role');

  const { error: flagError } = await admin
    .from('users')
    .update({ is_admin: true, last_admin_action_at: new Date().toISOString() })
    .eq('id', target.id);
  if (flagError) {
    if (previousSecurity) {
      await admin.from('admin_security').upsert(
        {
          user_id: target.id,
          role: previousSecurity.role,
          permissions: previousSecurity.permissions || {},
          is_active: previousSecurity.is_active
        },
        { onConflict: 'user_id' }
      );
    } else {
      await admin.from('admin_security').delete().eq('user_id', target.id);
    }
    throw new ApiError(502, 'DATABASE_ERROR', 'Could not update the administrator role');
  }
  invalidateAccess(target.id);
  require('../middleware/auth').invalidateUserCache(target.id);
  await audit.record(actor.user || { id: actor.user_id, username: actor.username }, 'security.role.assign', {
    targetType: 'user',
    targetId: target.id,
    details: {
      previous_role: targetAccess?.role || 'player',
      role,
      overrides: cleanOverrides
    },
    req
  });
  return {
    message: `${target.username} is now ${permissions.ROLES[role].label}`,
    role,
    permissions: permissions.effectivePermissions(role, cleanOverrides)
  };
}

async function updateSecurity(actor, targetId, patch = {}, req) {
  if (!hasPermission(actor, 'security.manage')) {
    throw ApiError.forbidden('ADMIN_PERMISSION_REQUIRED', 'You cannot manage administrator security');
  }
  const target = await loadUserById(Number(targetId));
  if (isOwnerEmail(target) && !actor.is_owner) {
    throw ApiError.forbidden('OWNER_PROTECTED', 'Only the owner can change owner security');
  }
  const row = await securityRow(target.id);
  if (!row) throw ApiError.notFound('ADMIN_NOT_FOUND', 'That account is not an administrator');

  const update = {};
  if (typeof patch.require_2fa === 'boolean') update.require_2fa = patch.require_2fa;
  // Turning the policy off for a member who already has an authenticator also
  // removes his authenticator, so the member signs in with a password only.
  // A voluntary authenticator (policy was already off) is not touched.
  const removeAuthenticator = row.require_2fa && patch.require_2fa === false && Boolean(row.totp_enabled);
  if (removeAuthenticator) {
    update.totp_enabled = false;
    update.totp_secret = null;
    update.totp_pending_secret = null;
    update.recovery_codes = [];
  }
  if (patch.ip_allowlist !== undefined) {
    if (!Array.isArray(patch.ip_allowlist)) {
      throw ApiError.badRequest('INVALID_ALLOWLIST', 'IP allowlist must be a list');
    }
    const allowlist = [...new Set(patch.ip_allowlist.map((entry) => String(entry).trim()).filter(Boolean))];
    if (allowlist.length > 50) throw ApiError.badRequest('ALLOWLIST_TOO_LONG', 'Use 50 IP rules or fewer');
    const invalid = allowlist.find((entry) => !validateAllowlistEntry(entry));
    if (invalid) throw ApiError.badRequest('INVALID_IP_RULE', `"${invalid}" is not a valid IP or CIDR range`);
    update.ip_allowlist = allowlist;
  }
  if (!Object.keys(update).length) {
    throw ApiError.badRequest('NO_CHANGES', 'No security settings were supplied');
  }

  const updated = await one(
    admin
      .from('admin_security')
      .update(update)
      .eq('user_id', target.id)
      .select(SECURITY_COLUMNS)
      .single(),
    'Could not update administrator security'
  );
  invalidateAccess(target.id);
  if (removeAuthenticator) {
    require('../middleware/auth').invalidateUserCache(target.id);
  }
  await audit.record(actor.user || { id: actor.user_id, username: actor.username }, 'security.policy.update', {
    targetType: 'user',
    targetId: target.id,
    details: update,
    req
  });
  if (removeAuthenticator) {
    await audit.record(actor.user || { id: actor.user_id, username: actor.username }, 'security.2fa.disable', {
      targetType: 'user',
      targetId: target.id,
      details: { via: 'policy' },
      req
    });
  }
  return {
    message: removeAuthenticator
      ? 'Security policy updated. Two-factor authentication is now off for this member.'
      : 'Security policy updated',
    security: surfaceSecurity(updated)
  };
}

const ADMIN_LIST_COLUMNS = 'id, username, email, avatar_url, avatar_emoji';

async function listAdmins() {
  const rows = await many(
    admin
      .from('admin_security')
      .select(SECURITY_COLUMNS)
      .order('created_at', { ascending: true })
      .limit(500),
    'Could not load administrators'
  );
  const ids = rows.map((row) => row.user_id);
  let users = [];
  if (ids.length) {
    users = await many(
      admin.from('users').select(ADMIN_LIST_COLUMNS).in('id', ids),
      'Could not load administrator accounts'
    );
  }

  if (env.adminEmails.length) {
    const owners = await many(
      admin.from('users').select(ADMIN_LIST_COLUMNS).in('email', env.adminEmails),
      'Could not load owner accounts'
    ).catch(() => []);
    const known = new Set(users.map((user) => user.id));
    owners.forEach((owner) => {
      if (!known.has(owner.id)) users.push(owner);
    });
  }

  const byUser = new Map(rows.map((row) => [String(row.user_id), row]));
  return users.map((user) => {
    const row = byUser.get(String(user.id));
    const owner = isOwnerEmail(user);
    const active = owner || Boolean(row?.is_active);
    const role = owner ? 'super_admin' : active ? row?.role || 'player' : 'player';
    return {
      id: user.id,
      username: user.username,
      email: user.email,
      avatar_url: user.avatar_url,
      avatar_emoji: user.avatar_emoji,
      is_owner: owner,
      role,
      role_label: permissions.ROLES[role]?.label || (role === 'player' ? 'Player' : role),
      is_active: active,
      overrides: row?.permissions || {},
      security: surfaceSecurity(row)
    };
  });
}

async function staffSessionsSummary(userIds) {
  const ids = userIds.filter(Boolean);
  if (!ids.length) return new Map();
  const rows = await many(
    admin
      .from('admin_sessions')
      .select('user_id, expires_at, revoked_at')
      .in('user_id', ids)
      .is('revoked_at', null)
      .gt('expires_at', new Date().toISOString()),
    'Could not load staff sessions'
  ).catch(() => []);
  const counts = new Map();
  rows.forEach((row) => counts.set(String(row.user_id), (counts.get(String(row.user_id)) || 0) + 1));
  return counts;
}

// Staff directory for the super admin console: every administrator identity
// with its 2FA policy and live session count. Read access is staff.view;
// changes go through updateStaff/revokeStaffSessions (staff.manage).
function isSuperAdmin(actor) {
  return actor?.role === 'super_admin';
}

async function staffDirectory(actor) {
  if (!isSuperAdmin(actor) || !hasPermission(actor, 'staff.view')) {
    throw ApiError.forbidden('ADMIN_PERMISSION_REQUIRED', 'You cannot view the staff directory');
  }
  // listAdmins() also returns switched-off rows: a demoted player keeps an
  // inactive admin_security row that grants no access. Staff means current
  // staff only, so drop every row that has no access.
  const admins = (await listAdmins()).filter((entry) => entry.is_active);
  const counts = await staffSessionsSummary(admins.map((entry) => entry.id));
  const rows = admins.map((entry) => ({
    ...entry,
    active_sessions: counts.get(String(entry.id)) || 0,
    manage_policy: canManageStaffPolicy(actor, entry)
  }));
  return {
    staff: rows,
    is_owner: Boolean(actor.is_owner),
    totals: {
      total: rows.length,
      with_2fa: rows.filter((entry) => entry.security?.totp_enabled).length,
      requiring_2fa: rows.filter((entry) => entry.security?.require_2fa).length,
      active_sessions: rows.reduce((sum, entry) => sum + entry.active_sessions, 0)
    },
    catalog: {
      roles: permissions.ROLES,
      permissions: permissions.PERMISSIONS,
      role_permissions: Object.fromEntries(
        Object.keys(permissions.ROLES).map((role) => [role, [...permissions.rolePermissions(role)]])
      )
    },
    generatedAt: new Date().toISOString()
  };
}

function canManageStaffPolicy(actor, target) {
  if (!isSuperAdmin(actor) || !hasPermission(actor, 'staff.manage')) return false;
  if (String(target.id) === String(actor.user_id)) return true;
  // Only the owner may change the 2FA policy of another owner or super admin.
  if (target.is_owner) return Boolean(actor.is_owner);
  if (target.role === 'super_admin') return Boolean(actor.is_owner);
  return true;
}

async function staffTarget(userId, actor) {
  // Only current staff can be changed. A switched-off row is a former member.
  const rows = (await listAdmins()).filter((entry) => entry.is_active);
  const target = rows.find((entry) => String(entry.id) === String(userId));
  if (!target) throw ApiError.notFound('ADMIN_NOT_FOUND', 'That account is not staff');
  if (!canManageStaffPolicy(actor, target)) {
    throw ApiError.forbidden('OWNER_PROTECTED', 'Only the owner can change this staff account');
  }
  return target;
}

async function updateStaff(actor, userId, patch = {}, req) {
  if (!isSuperAdmin(actor) || !hasPermission(actor, 'staff.manage')) {
    throw ApiError.forbidden('ADMIN_PERMISSION_REQUIRED', 'You cannot manage staff');
  }
  const target = await staffTarget(userId, actor);
  const result = await updateSecurity(actor, target.id, patch, req);
  const refreshed = await staffTarget(target.id, actor);
  return {
    ...result,
    staff: {
      ...refreshed,
      active_sessions: (await staffSessionsSummary([refreshed.id])).get(String(refreshed.id)) || 0,
      manage_policy: canManageStaffPolicy(actor, refreshed)
    }
  };
}

async function revokeStaffSessions(actor, userId, req) {
  if (!isSuperAdmin(actor) || !hasPermission(actor, 'staff.manage')) {
    throw ApiError.forbidden('ADMIN_PERMISSION_REQUIRED', 'You cannot manage staff');
  }
  const target = await staffTarget(userId, actor);
  const includeCurrent = String(target.id) === String(actor.user_id);
  const result = await revokeAllSessions(actor, target.id, req, { includeCurrent });
  return { ...result, staff_id: target.id, include_current: includeCurrent };
}

// Former staff: accounts that hold a switched-off admin_security row, plus the
// role they had. Role history comes from the audit trail (security.role.*),
// so no extra table is needed.
async function staffHistory(actor, { page = 1, q = '' } = {}) {
  if (!isSuperAdmin(actor) || !hasPermission(actor, 'staff.view')) {
    throw ApiError.forbidden('ADMIN_PERMISSION_REQUIRED', 'You cannot view staff history');
  }
  const all = await listAdmins();
  const inactive = all.filter((entry) => !entry.is_active);

  const roleEvents = await many(
    admin
      .from('admin_activity')
      .select('id, admin_id, admin_username, action, target_id, details, created_at')
      .in('action', ['security.role.assign', 'security.role.revoke'])
      .order('created_at', { ascending: false })
      .limit(500),
    'Could not load role history'
  ).catch(() => []);

  // Latest role change per target user, so each former member shows the role
  // they held when they left.
  const lastChange = new Map();
  roleEvents.forEach((event) => {
    if (!event.target_id) return;
    if (!lastChange.has(String(event.target_id))) lastChange.set(String(event.target_id), event);
  });

  const search = String(q || '').trim().toLowerCase();
  const rows = inactive
    .filter((entry) => !search || `${entry.username} ${entry.email}`.toLowerCase().includes(search))
    .map((entry) => {
      const change = lastChange.get(String(entry.id)) || null;
      const details = change?.details || {};
      return {
        id: entry.id,
        username: entry.username,
        email: entry.email,
        avatar_url: entry.avatar_url,
        avatar_emoji: entry.avatar_emoji,
        role: details.previous_role || entry.role || 'player',
        role_label:
          permissions.ROLES[details.previous_role || entry.role]?.label ||
          (details.previous_role || entry.role || 'player'),
        removed_at: change?.created_at || null,
        removed_by: change?.admin_username || null,
        removed_reason: change?.action || null,
        last_2fa_at: entry.security?.last_2fa_at || null
      };
    });

  const size = Math.min(Math.max(Number(page) || 1, 1), 200);
  return {
    rows: rows.slice(0, 200),
    total: rows.length,
    page: size,
    limit: 200
  };
}

// Recent staff events for the staff screen: role changes, 2FA policy edits and
// bulk session revokes.
async function staffActivity(actor, { limit = 40 } = {}) {
  if (!isSuperAdmin(actor) || !hasPermission(actor, 'staff.view')) {
    throw ApiError.forbidden('ADMIN_PERMISSION_REQUIRED', 'You cannot view staff activity');
  }
  const data = await audit.list({ page: 1, limit: Math.min(Math.max(Number(limit) || 40, 1), 200) }).catch(() => null);
  const wanted = new Set([
    'security.role.assign',
    'security.role.revoke',
    'security.policy.update',
    'security.sessions.revoke_all',
    'security.2fa.enable'
  ]);
  const activities = (data?.activities || []).filter((entry) => wanted.has(entry.action)).slice(0, 40);
  return { activities, generatedAt: new Date().toISOString() };
}

async function securityOverview(targetUserId, req) {
  const user = await loadUserById(targetUserId);
  const row = await securityRow(user.id);
  const [sessions, loginEvents, failureCount, admins] = await Promise.all([
    listSessions(user.id),
    many(
      admin
        .from('admin_login_events')
        .select(LOGIN_COLUMNS)
        .eq('user_id', user.id)
        .order('created_at', { ascending: false })
        .limit(25),
      'Could not load login history'
    ).catch(() => []),
    count(
      admin
        .from('admin_login_events')
        .select('id', { count: 'exact', head: true })
        .eq('success', false)
        .gte('created_at', new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString())
    ).catch(() => 0),
    listAdmins()
  ]);
  return {
    user: {
      id: user.id,
      username: user.username,
      email: user.email,
      is_owner: isOwnerEmail(user)
    },
    security: surfaceSecurity(row),
    sessions,
    loginEvents,
    failedAttempts24h: failureCount,
    admins
  };
}

async function mePayload(req) {
  const access = req.adminAccess;
  // Reuse the player-side equipped-items read (already 30s-cached) so the
  // header shows the avatar the admin has equipped in their profile.
  let equippedAvatar = null;
  try {
    const equipped = await userService.equippedFor(req.user.id);
    equippedAvatar = (equipped || []).find((item) => item.type === 'avatar') || null;
  } catch (_) {
    equippedAvatar = null;
  }
  const publicUser = publicAdminUser(req.user, access, access.security, equippedAvatar);
  // Effective permissions are already returned below; do not repeat the list
  // or the legacy map inside the user object.
  delete publicUser.permissions;
  delete publicUser.legacy_permissions;
  return {
    user: {
      ...publicUser,
      role: access.role,
      admin_role: access.role,
      role_label: access.role_label
    },
    role: access.role,
    role_label: access.role_label,
    is_owner: access.is_owner,
    effective_permissions: access.permissions,
    security: access.security,
    session: req.adminSession
      ? {
          id: req.adminSession.id,
          ip: req.adminSession.ip,
          user_agent: req.adminSession.user_agent,
          created_at: req.adminSession.created_at,
          last_seen_at: req.adminSession.last_seen_at,
          two_factor_verified: req.adminSession.two_factor_verified
        }
      : null,
    catalog: {
      roles: permissions.ROLES,
      permissions: permissions.PERMISSIONS,
      role_permissions: Object.fromEntries(
        Object.keys(permissions.ROLES).map((role) => [role, [...permissions.rolePermissions(role)]])
      )
    }
  };
}

module.exports = {
  ACCESS_TTL_MS,
  isOwnerEmail,
  getAccess,
  invalidateAccess,
  requireAdminAccess,
  requirePermission,
  requireAdminSession,
  ensureAdminSession,
  recordSession,
  listSessions,
  revokeSession,
  revokeAllSessions,
  revokeCurrentSession,
  recordLoginEvent,
  login,
  complete2fa,
  start2fa,
  enable2fa,
  disable2fa,
  regenerateRecoveryCodes,
  setRole,
  updateSecurity,
  listAdmins,
  securityOverview,
  securityRow,
  staffDirectory,
  staffHistory,
  staffActivity,
  updateStaff,
  revokeStaffSessions,
  mePayload,
  hasPermission,
  requestIp,
  userAgent
};
