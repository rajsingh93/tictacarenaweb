'use strict';

const env = require('../config/env');
const { admin } = require('../config/supabase');
const { verify, decode } = require('../utils/jwt');
const { ApiError } = require('../utils/ApiError');
const { getAuthUserById, providersForAuthUser } = require('../utils/authUsers');
const banService = require('../services/ban.service');

const SUPPORT_COOKIE = 'tta_support';
const USER_CACHE = new Map();
const USER_CACHE_TTL = 15 * 1000;
const USER_PROMISES = new Map();
const GUEST_PLACEHOLDER_RE = /@guest\.tictacarena\.invalid$/i;

const ACCOUNT_ROLES = Object.freeze({
  UNAUTHENTICATED: 'unauthenticated',
  GUEST: 'guest',
  PLAYER: 'player',
  ADMIN: 'admin',
  OWNER: 'owner'
});

const DB_USER_COLUMNS =
  'id, auth_user_id, username, email, is_admin, is_verified, email_verified, is_anonymous, guest_upgrade_email, guest_upgrade_username, guest_upgraded_at, is_banned, ban_reason, banned_until, last_admin_action_at, is_bot, bio, level, xp, xp_to_next, coins, score, wins, losses, draws, rank_title, is_online, avatar_url, avatar_emoji, last_seen, last_login_date, login_streak, created_at, session_invalid_before';

function isPlaceholderEmail(email) {
  return GUEST_PLACEHOLDER_RE.test(String(email || '').trim());
}

function getCachedUser(id) {
  const entry = USER_CACHE.get(Number(id));
  if (!entry) return null;
  if (Date.now() > entry.expires) {
    USER_CACHE.delete(Number(id));
    return null;
  }
  return entry.data;
}

function setCachedUser(id, data) {
  if (USER_CACHE.size > 2000) {
    const oldestKey = USER_CACHE.keys().next().value;
    USER_CACHE.delete(oldestKey);
  }
  USER_CACHE.set(Number(id), {
    data,
    expires: Date.now() + USER_CACHE_TTL
  });
}

function invalidateUserCache(id) {
  if (id) {
    USER_CACHE.delete(Number(id));
    USER_PROMISES.delete(Number(id));
  } else {
    USER_CACHE.clear();
    USER_PROMISES.clear();
  }
}

function clearExpiredSuspension(user) {
  if (!user?.is_banned || !user.banned_until) return user;
  if (new Date(user.banned_until).getTime() > Date.now()) return user;
  const releaseSession = banService.isBanSessionRevocation(user);
  user.is_banned = false;
  user.banned_until = null;
  user.ban_reason = null;
  const update = { is_banned: false, banned_until: null, ban_reason: null, banned_by: null };
  if (releaseSession) {
    user.session_invalid_before = null;
    update.session_invalid_before = null;
  }
  admin
    .from('users')
    .update(update)
    .eq('id', user.id)
    .then(() => {})
    .catch(() => {});
  banService.markBanChanged();
  return user;
}

/**
 * Reconciles the database user record against trusted Supabase Auth truth.
 * Never allows an anonymous or unconfirmed Supabase account to inherit
 * verified player, owner, or admin privileges, while safely completing DB
 * state when an upgraded account has already been finalized in Supabase Auth.
 */
async function reconcileUserWithSupabase(dbUser, knownAuthUser = undefined) {
  if (!dbUser?.auth_user_id) return dbUser;

  let authUser = knownAuthUser;
  if (authUser === undefined) {
    try {
      authUser = await getAuthUserById(dbUser.auth_user_id);
    } catch (_) {
      return dbUser;
    }
  }

  if (!authUser) {
    throw ApiError.unauthorized('SESSION_USER_MISSING', 'Account no longer exists');
  }

  const authAnon = authUser.is_anonymous === true;
  const authConfirmed = Boolean(authUser.email_confirmed_at || authUser.confirmed_at);
  const authEmail = String(authUser.email || '').trim().toLowerCase();
  const hasRealEmail = Boolean(authEmail) && !isPlaceholderEmail(authEmail);
  const providers = providersForAuthUser(authUser);
  const awaitingPasswordStep =
    dbUser.is_anonymous === true &&
    Boolean(dbUser.guest_upgrade_email) &&
    !providers.includes('google');

  // Recovery: Supabase Auth already transitioned this user to permanent+confirmed
  // (e.g., Google link or interrupted verification after password step) — align DB row.
  if (!authAnon && authConfirmed && hasRealEmail && !awaitingPasswordStep && (dbUser.is_anonymous === true || !dbUser.email_verified)) {
    const patch = {
      email: authEmail,
      email_verified: true
    };
    if (dbUser.is_anonymous === true) {
      patch.is_anonymous = false;
      patch.guest_upgrade_email = null;
      patch.guest_upgrade_username = null;
      patch.guest_upgraded_at = dbUser.guest_upgraded_at || new Date().toISOString();
    }
    const { data: synced } = await admin
      .from('users')
      .update(patch)
      .eq('id', dbUser.id)
      .select(DB_USER_COLUMNS)
      .maybeSingle();
    if (synced) {
      try {
        await admin.from('signup_intents').delete().eq('auth_user_id', dbUser.auth_user_id);
      } catch (_) {}
      return synced;
    }
  }

  // Hard server invariant: anonymous or unconfirmed Supabase Auth accounts can
  // NEVER operate as verified permanent accounts or administrators.
  if (authAnon) {
    return {
      ...dbUser,
      is_anonymous: true,
      email_verified: false,
      is_verified: false,
      is_admin: false
    };
  }
  if (!authConfirmed) {
    return {
      ...dbUser,
      email_verified: false,
      is_admin: false
    };
  }
  return dbUser;
}

function isJwtFormat(token) {
  return typeof token === 'string' && /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token.trim());
}

async function fetchDbUserBy({ id = null, authUserId = null, knownAuthUser = undefined, allowBanned = false }) {
  let query = admin.from('users').select(DB_USER_COLUMNS);
  if (id != null) query = query.eq('id', id);
  else query = query.eq('auth_user_id', authUserId);

  const { data: dbUser, error } = await query.maybeSingle();
  if (error) throw new ApiError(502, 'DATABASE_ERROR', 'Could not load your account');
  if (!dbUser) throw ApiError.unauthorized('SESSION_USER_MISSING', 'Account no longer exists');
  clearExpiredSuspension(dbUser);
  if (!allowBanned) banService.assertNotBanned(dbUser);

  const synced = await reconcileUserWithSupabase(dbUser, knownAuthUser);
  setCachedUser(synced.id, synced);
  return synced;
}

async function loadUserFromToken(token, { allowBanned = false } = {}) {
  let sessionPayload = null;
  let sessionVerifyError = null;
  try {
    sessionPayload = verify(token);
  } catch (err) {
    sessionVerifyError = err;
  }

  if (sessionPayload) {
    if (sessionPayload.purpose !== 'session') {
      throw ApiError.unauthorized('INVALID_SESSION', 'Invalid session');
    }

    const userId = Number(sessionPayload.sub);
    let data = getCachedUser(userId);

    if (!data) {
      let promise = USER_PROMISES.get(userId);
      if (!promise) {
        promise = fetchDbUserBy({ id: userId, allowBanned }).finally(() => USER_PROMISES.delete(userId));
        USER_PROMISES.set(userId, promise);
      }
      data = await promise;
    } else {
      clearExpiredSuspension(data);
      if (!allowBanned) banService.assertNotBanned(data);
    }

    assertSessionNotRevoked(sessionPayload, data);
    return applyAccessContext(data);
  }

  // Fallback: validate genuine Supabase Auth access tokens server-side via getUser().
  if (!isJwtFormat(token)) {
    throw sessionVerifyError || ApiError.unauthorized('INVALID_SESSION', 'Invalid session');
  }

  const { data: authRes, error: authErr } = await admin.auth.getUser(token);
  if (authErr || !authRes?.user?.id) {
    throw ApiError.unauthorized('INVALID_SESSION', 'Your session has expired. Please sign in again.');
  }

  const authUser = authRes.user;
  const decoded = decode(token) || {};
  const data = await fetchDbUserBy({ authUserId: authUser.id, knownAuthUser: authUser, allowBanned });
  assertSessionNotRevoked(decoded, data);
  return applyAccessContext(data);
}

function assertSessionNotRevoked(payload, user) {
  if (!user?.session_invalid_before) return;
  const issuedAt = Number(payload?.iat) * 1000;
  const invalidBefore = new Date(user.session_invalid_before).getTime();
  if (!issuedAt || issuedAt < invalidBefore) {
    throw ApiError.unauthorized('SESSION_REVOKED', 'Your session has ended. Please sign in again.');
  }
}

function sessionTokenFromRequest(req) {
  const header = String(req.headers?.authorization || '');
  if (/^Bearer\s+/i.test(header)) return header.replace(/^Bearer\s+/i, '').trim();
  return req.cookies?.[env.sessionCookie] || null;
}

function isOwner(user) {
  if (!user || user.is_anonymous === true || user.email_verified !== true) return false;
  const email = String(user.email || '').trim().toLowerCase();
  return Boolean(email) && !isPlaceholderEmail(email) && env.adminEmails.includes(email);
}

function isGuest(user) {
  return Boolean(user && user.is_anonymous === true);
}

function permissionsFor(user) {
  if (!user) {
    return {
      play_matches: false,
      training: false,
      world_chat: false,
      explore_all_pages: true,
      leaderboard: true,
      friends: false,
      private_chat: false,
      shop_buy: false,
      shop_equip: false,
      topup_purchase: false,
      vault_transactions: false,
      tournaments_join: false,
      achievements_claim: false,
      reward_claim: false,
      mail_send: false,
      avatar_upload: false,
      change_password: false,
      bind_email: false,
      admin_panel: false
    };
  }
  const guest = isGuest(user);
  const verifiedUser = !guest && user.email_verified === true;
  return {
    play_matches: true,
    training: true,
    world_chat: true,
    explore_all_pages: true,
    leaderboard: true,
    friends: verifiedUser,
    private_chat: verifiedUser,
    shop_buy: verifiedUser,
    shop_equip: verifiedUser,
    topup_purchase: verifiedUser,
    vault_transactions: verifiedUser,
    tournaments_join: verifiedUser,
    achievements_claim: verifiedUser,
    reward_claim: verifiedUser,
    mail_send: verifiedUser,
    avatar_upload: verifiedUser,
    change_password: verifiedUser,
    bind_email: guest,
    admin_panel: verifiedUser && (Boolean(user.is_admin) || isOwner(user))
  };
}

function roleFor(user) {
  if (!user) return ACCOUNT_ROLES.UNAUTHENTICATED;
  if (isGuest(user)) return ACCOUNT_ROLES.GUEST;
  if (user.email_verified !== true) return ACCOUNT_ROLES.UNAUTHENTICATED;
  if (isOwner(user)) return ACCOUNT_ROLES.OWNER;
  if (user.is_admin) return ACCOUNT_ROLES.ADMIN;
  return ACCOUNT_ROLES.PLAYER;
}

function applyAccessContext(user) {
  if (!user) return null;
  if (isGuest(user) || user.email_verified !== true) {
    user.is_admin = false;
    user.is_verified = false;
  } else if (isOwner(user)) {
    user.is_admin = true;
  }
  user.role = roleFor(user);
  user.account_type = user.is_anonymous ? 'guest' : user.is_admin ? 'admin' : 'verified';
  user.permissions = permissionsFor(user);
  return user;
}

async function requireAuth(req, res, next) {
  try {
    const token = sessionTokenFromRequest(req);
    if (!token) throw ApiError.unauthorized('NO_SESSION', 'Please sign in to continue');
    const user = await loadUserFromToken(token);

    // Anonymous (guest) accounts stay usable so their progress survives the
    // upgrade. Account-only routes call `requireFullAccount` or `requirePermission`.
    if (user.email_verified !== true && user.is_anonymous !== true) {
      throw new ApiError(
        403,
        'EMAIL_NOT_VERIFIED',
        'Please verify your email address before continuing.',
        { email: user.email }
      );
    }
    req.user = applyAccessContext(user);
    next();
  } catch (error) {
    next(error);
  }
}

async function optionalAuth(req, res, next) {
  const token = sessionTokenFromRequest(req);
  if (!token) return next();
  try {
    const user = await loadUserFromToken(token);
    if (user.email_verified === true || user.is_anonymous === true) {
      req.user = applyAccessContext(user);
    }
  } catch (_) {
    req.user = null;
  }
  next();
}

/**
 * Blocks account-only features for anonymous guests or unverified sessions.
 * Uses only server-verified user identity, never client-supplied role data.
 */
function requireFullAccount(req, res, next) {
  if (!req.user) {
    return next(ApiError.unauthorized('NO_SESSION', 'Please sign in to continue'));
  }
  if (isGuest(req.user)) {
    return next(
      new ApiError(
        403,
        'ACCOUNT_REQUIRED',
        'Bind an email to your guest account to unlock this feature. Your guest progress will be kept.',
        { guest: true, upgrade: true, return_to: req.originalUrl }
      )
    );
  }
  if (req.user.email_verified !== true) {
    return next(
      new ApiError(
        403,
        'EMAIL_NOT_VERIFIED',
        'Please verify your email address before continuing.',
        { email: req.user.email }
      )
    );
  }
  return next();
}

function requirePermission(permission) {
  return function permissionCheck(req, res, next) {
    if (!req.user) {
      return next(ApiError.unauthorized('NO_SESSION', 'Please sign in to continue'));
    }
    if (!req.user.permissions?.[permission]) {
      if (isGuest(req.user)) {
        return requireFullAccount(req, res, next);
      }
      return next(
        ApiError.forbidden('PERMISSION_DENIED', 'You do not have permission to perform this action.')
      );
    }
    return next();
  };
}

/**
 * Support-only authentication.
 *
 * A normally banned account is allowed through only on the support routes that
 * call these guards. The session cookie (banned while signed in) or the
 * short-lived support cookie (blocked at sign-in) proves the identity, and no
 * other route in the app uses either path with a ban bypassed.
 */
async function authenticateSupport(req) {
  const sessionToken = sessionTokenFromRequest(req);
  if (sessionToken) {
    try {
      return await loadUserFromToken(sessionToken, { allowBanned: true });
    } catch (error) {
      if (!req.cookies?.[SUPPORT_COOKIE]) throw error;
    }
  }

  const supportToken = req.cookies?.[SUPPORT_COOKIE];
  if (!supportToken) throw ApiError.unauthorized('NO_SESSION', 'Please sign in to continue');

  const payload = verify(supportToken);
  if (payload?.purpose !== 'support') {
    throw ApiError.unauthorized('INVALID_TOKEN', 'Invalid support access');
  }
  const userId = Number(payload.sub);
  if (!Number.isInteger(userId) || userId <= 0) {
    throw ApiError.unauthorized('INVALID_TOKEN', 'Invalid support access');
  }
  return fetchDbUserBy({ id: userId, allowBanned: true });
}

function supportAccount(user) {
  if (user.email_verified !== true && user.is_anonymous !== true) {
    throw new ApiError(
      403,
      'EMAIL_NOT_VERIFIED',
      'Please verify your email address before continuing.',
      { email: user.email }
    );
  }
  return applyAccessContext(user);
}

async function requireSupportAuth(req, res, next) {
  try {
    req.user = supportAccount(await authenticateSupport(req));
    next();
  } catch (error) {
    next(error);
  }
}

async function optionalSupportAuth(req, res, next) {
  try {
    req.user = supportAccount(await authenticateSupport(req));
  } catch (_) {
    req.user = null;
  }
  next();
}

module.exports = {
  ACCOUNT_ROLES,
  SUPPORT_COOKIE,
  requireAuth,
  optionalAuth,
  requireSupportAuth,
  optionalSupportAuth,
  requireFullAccount,
  requirePermission,
  isOwner,
  isGuest,
  roleFor,
  permissionsFor,
  applyAccessContext,
  isPlaceholderEmail,
  loadUserFromToken,
  sessionTokenFromRequest,
  assertSessionNotRevoked,
  invalidateUserCache
};
