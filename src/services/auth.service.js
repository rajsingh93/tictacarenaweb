'use strict';

const { createClient } = require('@supabase/supabase-js');
const env = require('../config/env');
const { admin, authClient } = require('../config/supabase');
const { ApiError } = require('../utils/ApiError');
const { sign, verify, signSession, signSupportToken, signSignupToken, verifySignupToken } = require('../utils/jwt');
const {
  isSecureRequest,
  cookieOptions,
  clearOAuthVerifierCookie,
  setNamedCookie,
  clearNamedCookie
} = require('../utils/cookies');
const { getAuthUserById, findAuthUserByEmail, providersForAuthUser } = require('../utils/authUsers');
const { cleanText } = require('../utils/sanitize');
const { sessionUser } = require('../utils/mappers');
const { originAllowed } = require('../utils/origin');
const banService = require('./ban.service');

const SUPPORT_COOKIE = 'tta_support';
const SUPPORT_MAX_AGE = 2 * 60 * 60 * 1000;
const OAUTH_COOKIE = 'tta_oauth_verifier';
const OAUTH_ORIGIN_COOKIE = 'tta_oauth_origin';
const OAUTH_ORIGIN_MAX_AGE = 10 * 60 * 1000;
const GUEST_LINK_COOKIE = 'tta_guest_link';
const GUEST_LINK_PURPOSE = 'guest_link';
const GUEST_UPGRADE_MAX_AGE = 24 * 60 * 60 * 1000;
const USER_AUTH_COLUMNS =
  'id, auth_user_id, username, email, is_admin, is_verified, email_verified, is_anonymous, guest_upgrade_email, guest_upgrade_username, guest_upgraded_at, is_banned, ban_reason, banned_until, last_admin_action_at, level, xp, xp_to_next, score, rank_title, wins, losses, draws, coins, bio, avatar_url, avatar_emoji, is_online, last_seen, last_login_date, login_streak, session_invalid_before, created_at';
const INTENT_COLUMNS =
  'id, auth_user_id, email, username, return_to, expires_at, created_at, last_verification_sent_at, verification_used_at';
const RESEND_COOLDOWN_MS = 60 * 1000;

const PKCE_STORAGE_KEY = /code-verifier/;

function verificationRedirect() {
  return `${env.siteUrl.replace(/\/$/, '')}/pages/confirm-email.html?confirmed=1`;
}

function guestVerificationRedirect() {
  return `${env.siteUrl.replace(/\/$/, '')}/pages/confirm-email.html?guest=1`;
}

/** Only same-site absolute paths are allowed as post-auth destinations. */
function safeReturnTo(value) {
  const raw = String(value || '').trim();
  if (!raw || raw.length > 300) return '';
  if (!raw.startsWith('/') || raw.startsWith('//')) return '';
  if (/[\\\u0000-\u001f]/.test(raw)) return '';
  return raw;
}

function requestOrigin(req) {
  const proto = String(req.headers?.['x-forwarded-proto'] || req.protocol || 'http')
    .split(',')[0]
    .trim()
    .toLowerCase();
  const host = req.get ? req.get('host') : req.headers?.host;
  if (!host) return env.siteUrl;
  const candidate = `${proto === 'https' ? 'https' : 'http'}://${host}`;
  // A forged Host header must never become the OAuth redirect base.
  return originAllowed(candidate) ? candidate : env.siteUrl;
}

function oauthBase(req) {
  return requestOrigin(req);
}

function setOriginCookie(res, origin, req) {
  res.cookie(OAUTH_ORIGIN_COOKIE, sign({ value: origin, purpose: 'oauth_origin' }, '10m'), cookieOptions(OAUTH_ORIGIN_MAX_AGE, req));
}

function readOriginCookie(req) {
  const signed = req.cookies?.[OAUTH_ORIGIN_COOKIE];
  if (!signed) return null;
  try {
    const payload = verify(signed);
    if (payload.purpose !== 'oauth_origin') return null;
    const origin = String(payload.value || '');
    if (!/^https?:\/\/[^/]+$/.test(origin)) return null;
    return origin;
  } catch (_) {
    return null;
  }
}

function clearOriginCookie(res, req) {
  const secure = isSecureRequest(req);
  res.clearCookie(OAUTH_ORIGIN_COOKIE, {
    httpOnly: true,
    secure,
    sameSite: secure ? env.cookieSameSite : 'lax',
    path: '/'
  });
}

function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

function authErrorToApi(error) {
  const message = String(error?.message || 'Authentication failed');
  if (/already registered|already exists/i.test(message)) {
    return ApiError.conflict('EMAIL_IN_USE', 'An account with this email already exists');
  }
  if (/invalid login credentials/i.test(message)) {
    return ApiError.unauthorized('INVALID_CREDENTIALS', 'Incorrect email or password');
  }
  if (/email not confirmed/i.test(message)) {
    return new ApiError(403, 'EMAIL_NOT_VERIFIED', 'Please verify your email before signing in');
  }
  if (/password should be at least/i.test(message)) {
    return ApiError.badRequest('WEAK_PASSWORD', 'Password must be at least 8 characters');
  }
  if (/rate limit|too many/i.test(message)) {
    return ApiError.tooMany('RATE_LIMITED', 'Too many attempts. Please wait a moment.');
  }
  if (/for security purposes/i.test(message)) {
    const seconds = Number((message.match(/after (\d+) seconds?/i) || [])[1]) || 0;
    return new ApiError(
      429,
      'RATE_LIMITED',
      seconds
        ? `Please wait ${seconds} second${seconds === 1 ? '' : 's'} before requesting another email.`
        : 'Please wait a moment before requesting another email.',
      seconds ? { retryAfter: seconds } : undefined
    );
  }
  if (/provider is not enabled|unsupported provider/i.test(message)) {
    return new ApiError(503, 'PROVIDER_UNAVAILABLE', 'Google sign-in is not enabled yet');
  }
  if (/anonymous sign-ins are disabled|anonymous_provider_disabled/i.test(message)) {
    return new ApiError(
      503,
      'GUEST_DISABLED',
      'Guest play is not available right now. Please create a free account instead.'
    );
  }
  if (/manual linking|linking is disabled/i.test(message)) {
    return new ApiError(
      503,
      'MANUAL_LINKING_DISABLED',
      'Google account linking is not available right now. Use email to keep your progress.'
    );
  }
  if (/identity.*already.*(?:linked|exists)|already linked/i.test(message)) {
    return new ApiError(
      409,
      'IDENTITY_ALREADY_LINKED',
      'That sign-in method already belongs to another account. Sign in to that account instead.'
    );
  }
  if (/(?:sending|send)\s+(?:the\s+|an\s+)?(?:confirmation|email\s+change|recovery|magic\s+link)?\s*email|error\s+sending\s+email|smtp/i.test(message)) {
    return new ApiError(
      503,
      'EMAIL_DELIVERY_FAILED',
      'We could not send the verification email. Please check the email address or try again in a few minutes.'
    );
  }
  return new ApiError(400, 'AUTH_ERROR', message);
}

function normalizeUsername(value) {
  return cleanText(value, 24)
    .replace(/[^a-zA-Z0-9_ ]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

async function usernameExists(username, { ignoreAuthUserId = null } = {}) {
  const needle = String(username || '').trim().toLowerCase();
  const escaped = String(username || '').trim().replace(/[\\%_]/g, '\\$&');
  const { data: users, error } = await admin
    .from('users')
    .select('id, auth_user_id, username')
    .ilike('username', escaped);
  if (error) throw new ApiError(502, 'DATABASE_ERROR', 'Could not check username availability');

  if (
    (users || []).some(
      (row) =>
        (!ignoreAuthUserId || row.auth_user_id !== ignoreAuthUserId) &&
        String(row.username || '').trim().toLowerCase() === needle
    )
  ) {
    return true;
  }

  const now = new Date().toISOString();
  const { data: intents, error: intentError } = await admin
    .from('signup_intents')
    .select('id, auth_user_id, username')
    .ilike('username', escaped)
    .gte('expires_at', now);
  if (intentError) throw new ApiError(502, 'DATABASE_ERROR', 'Could not check username availability');
  return (intents || []).some(
    (row) =>
      (!ignoreAuthUserId || row.auth_user_id !== ignoreAuthUserId) &&
      String(row.username || '').trim().toLowerCase() === needle
  );
}

async function uniqueUsername(base, { ignoreAuthUserId = null } = {}) {
  const clean = normalizeUsername(base) || 'Player';
  let candidate = clean.length < 3 ? `${clean}Player`.slice(0, 20) : clean.slice(0, 20);
  if (!(await usernameExists(candidate, { ignoreAuthUserId }))) return candidate;
  for (let i = 0; i < 50; i += 1) {
    const suffix = String(Math.floor(1000 + Math.random() * 9000));
    candidate = `${clean.slice(0, 15)}${suffix}`;
    if (!(await usernameExists(candidate, { ignoreAuthUserId }))) return candidate;
  }
  throw ApiError.conflict('USERNAME_TAKEN', 'Could not find an available username');
}

async function cleanupExpiredIntents() {
  await admin.from('signup_intents').delete().lt('expires_at', new Date().toISOString());
}

async function findIntent({ authUserId, email }) {
  if (authUserId) {
    const { data } = await admin
      .from('signup_intents')
      .select(INTENT_COLUMNS)
      .eq('auth_user_id', authUserId)
      .maybeSingle();
    if (data) return data;
  }
  if (email) {
    const { data } = await admin
      .from('signup_intents')
      .select(INTENT_COLUMNS)
      .eq('email', normalizeEmail(email))
      .maybeSingle();
    if (data) return data;
  }
  return null;
}

async function ensurePublicUser(authUser, preferredUsername) {
  const authUserId = authUser.id;
  const isConfirmed = Boolean(authUser.email_confirmed_at || authUser.confirmed_at);
  if (!isConfirmed) {
    throw new ApiError(403, 'EMAIL_NOT_VERIFIED', 'Please verify your email address before continuing.');
  }

  const { data: existing, error: existingError } = await admin
    .from('users')
    .select(USER_AUTH_COLUMNS)
    .eq('auth_user_id', authUserId)
    .maybeSingle();
  if (existingError) throw new ApiError(502, 'DATABASE_ERROR', 'Could not load your profile');
  if (existing) {
    const shouldBeAdmin = !existing.is_admin && env.adminEmails.includes(normalizeEmail(existing.email || authUser.email));
    // Recovery path: the guest verified the email (or reset a password) but
    // the completion call was interrupted. Finalize the same row on the next
    // authenticated request instead of leaving it half-upgraded.
    const completedGuestUpgrade =
      existing.is_anonymous === true &&
      isConfirmed &&
      Boolean(authUser.email) &&
      !/@guest\.tictacarena\.invalid$/i.test(String(authUser.email));
    if (existing.email_verified && !shouldBeAdmin && !completedGuestUpgrade) return existing;

    const patch = {};
    if (!existing.email_verified) patch.email_verified = true;
    if (shouldBeAdmin) patch.is_admin = true;
    if (completedGuestUpgrade) {
      patch.is_anonymous = false;
      patch.email = normalizeEmail(authUser.email);
      patch.email_verified = true;
      patch.guest_upgrade_email = null;
      patch.guest_upgrade_username = null;
      patch.guest_upgraded_at = new Date().toISOString();
    }
    const { data: upgraded, error } = await admin
      .from('users')
      .update(patch)
      .eq('id', existing.id)
      .select(USER_AUTH_COLUMNS)
      .maybeSingle();
    if (error || !upgraded) {
      throw new ApiError(502, 'DATABASE_ERROR', 'Could not update your verification status');
    }
    require('../middleware/auth').invalidateUserCache(existing.id);
    return upgraded;
  }

  const intent = await findIntent({ authUserId, email: authUser.email });
  const metadata = authUser.user_metadata || {};
  const rawUsername =
    intent?.username ||
    preferredUsername ||
    metadata.username ||
    metadata.full_name ||
    metadata.name ||
    String(authUser.email || '').split('@')[0];

  // The signup reservation belongs to this auth user, so it must not count as
  // a competing claim on the same username while its profile is created.
  const username = await uniqueUsername(rawUsername, { ignoreAuthUserId: authUserId });
  const email = normalizeEmail(authUser.email);
  const isAdmin = env.adminEmails.includes(email);

  const { data: created, error: createError } = await admin
    .from('users')
    .insert({
      auth_user_id: authUserId,
      username,
      email,
      avatar_emoji: '👤',
      is_admin: isAdmin,
      email_verified: isConfirmed,
      login_streak: 1,
      last_login_date: new Date().toISOString().slice(0, 10)
    })
    .select(USER_AUTH_COLUMNS)
    .single();

  if (createError) {
    if (createError.code === '23505') {
      const { data: retry } = await admin
        .from('users')
        .select(USER_AUTH_COLUMNS)
        .eq('auth_user_id', authUserId)
        .maybeSingle();
      if (retry) return retry;
      throw ApiError.conflict('SIGNUP_CONFLICT', 'That username or email is already in use');
    }
    throw new ApiError(502, 'DATABASE_ERROR', 'Could not create your profile');
  }

  await admin.from('user_settings').upsert({ user_id: created.id }, { onConflict: 'user_id' });

  await admin.from('notifications').insert({
    user_id: created.id,
    type: 'reward',
    title: 'Welcome to TicTacArena!',
    description: 'Your account is ready. Here is a welcome gift to get you started.',
    action_data: { coins: 100 },
    reward_coins: 100
  });

  await admin.from('coin_transactions').insert({
    user_id: created.id,
    amount: 500,
    type: 'initial',
    description: 'Welcome bonus'
  });

  if (intent) {
    await admin.from('signup_intents').delete().eq('id', intent.id);
  }

  return created;
}

// ---------------------------------------------------------------------------
// Guest (anonymous) accounts
// ---------------------------------------------------------------------------

function guestPlaceholderEmail(authUserId) {
  return `guest-${authUserId}@guest.tictacarena.invalid`;
}

async function guestUsername() {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const candidate = `Guest${Math.floor(1000 + Math.random() * 9000)}`;
    if (!(await usernameExists(candidate))) return candidate;
  }
  throw new ApiError(503, 'GUEST_NAME_UNAVAILABLE', 'Could not create a guest name. Please try again.');
}

function readGuestLink(req) {
  const signed = req?.cookies?.[GUEST_LINK_COOKIE];
  if (!signed) return null;
  try {
    const payload = verify(signed);
    if (payload.purpose !== GUEST_LINK_PURPOSE) return null;
    if (!payload.authUserId || !payload.refreshToken) return null;
    return { authUserId: payload.authUserId, refreshToken: payload.refreshToken };
  } catch (_) {
    return null;
  }
}

function saveGuestLink(res, req, authUserId, refreshToken) {
  const value = sign(
    { purpose: GUEST_LINK_PURPOSE, authUserId, refreshToken },
    `${env.sessionDays}d`
  );
  setNamedCookie(res, GUEST_LINK_COOKIE, value, env.sessionDays * 24 * 60 * 60 * 1000, req);
}

function clearGuestLink(res, req) {
  clearNamedCookie(res, GUEST_LINK_COOKIE, req);
}

/**
 * Returns a Supabase client that acts as the guest. The refresh token lives in
 * an httpOnly signed cookie, so the browser never sees the Supabase session.
 */
async function guestClient(req, res, authUserId, { pkce = false } = {}) {
  const link = readGuestLink(req);
  if (!link || String(link.authUserId) !== String(authUserId)) {
    throw new ApiError(
      401,
      'GUEST_SESSION_EXPIRED',
      'Your guest session has ended. Sign in or create an account to continue. Your guest progress is still saved.'
    );
  }
  const client = pkce
    ? createPkceClient(req, res)
    : createClient(env.supabaseUrl, env.supabaseAnonKey, {
        auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false, flowType: 'implicit' }
      });
  const { data, error } = await client.auth.refreshSession({ refresh_token: link.refreshToken });
  if (error || !data?.session) {
    throw new ApiError(
      401,
      'GUEST_SESSION_EXPIRED',
      'Your guest session has ended. Sign in or create an account to continue. Your guest progress is still saved.'
    );
  }
  saveGuestLink(res, req, authUserId, data.session.refresh_token);
  await client.auth.setSession({
    access_token: data.session.access_token,
    refresh_token: data.session.refresh_token
  });
  return { client, session: data.session };
}

async function createGuestProfile(authUser) {
  let lastError = null;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const username = await guestUsername();
    const { data: created, error } = await admin
      .from('users')
      .insert({
        auth_user_id: authUser.id,
        username,
        email: guestPlaceholderEmail(authUser.id),
        avatar_emoji: '\u{1F464}',
        is_anonymous: true,
        email_verified: false,
        login_streak: 1,
        last_login_date: new Date().toISOString().slice(0, 10)
      })
      .select(USER_AUTH_COLUMNS)
      .single();

    if (!error && created) {
      await admin.from('user_settings').upsert({ user_id: created.id }, { onConflict: 'user_id' });
      await admin.from('coin_transactions').insert({
        user_id: created.id,
        amount: 500,
        type: 'initial',
        description: 'Guest starting balance'
      });
      return created;
    }

    lastError = error;
    if (error?.code === '23505') {
      const { data: existingByAuth } = await admin
        .from('users')
        .select(USER_AUTH_COLUMNS)
        .eq('auth_user_id', authUser.id)
        .maybeSingle();
      if (existingByAuth) return existingByAuth;
      // Concurrent username collision — retry with a fresh candidate.
      continue;
    }
    break;
  }

  throw new ApiError(
    502,
    'DATABASE_ERROR',
    lastError?.message ? 'Could not create your guest profile' : 'Could not create your guest profile'
  );
}

/**
 * Restores the same anonymous guest from the signed guest-link cookie without
 * creating a new Supabase user. Returns the public user row, or null when the
 * link is missing, expired or no longer belongs to a guest account.
 */
async function recoverGuestFromLink(req, res) {
  const link = readGuestLink(req);
  if (!link?.authUserId) return null;

  try {
    await guestClient(req, res, link.authUserId);
  } catch (error) {
    if (error?.code === 'GUEST_SESSION_EXPIRED') return null;
    throw error;
  }

  const { data: row, error } = await admin
    .from('users')
    .select(USER_AUTH_COLUMNS)
    .eq('auth_user_id', link.authUserId)
    .maybeSingle();
  if (error) throw new ApiError(502, 'DATABASE_ERROR', 'Could not load your guest profile');
  if (!row || !row.is_anonymous) {
    clearGuestLink(res, req);
    return null;
  }

  const cleared = await banService.clearExpiredBan(row);
  if (banService.banInfo(cleared)) throw banService.banError(cleared);
  if (row.is_banned && !banService.banInfo(cleared)) {
    require('../middleware/auth').invalidateUserCache(row.id);
  }
  return touchLogin(cleared);
}

async function startGuest(req, res) {
  // `optionalAuth` hides a rejected session, so a banned guest could otherwise
  // receive a fresh anonymous account just by reloading the site. Check the
  // presented token first and keep the ban in force.
  const presentedToken = require('../middleware/auth').sessionTokenFromRequest(req);
  if (presentedToken) {
    const status = await banStatusFor(presentedToken);
    if (status.banned) {
      throw new ApiError(
        403,
        'ACCOUNT_BANNED',
        'This account is banned and cannot start a new session.',
        { ban: { ...status.ban, username: status.username || null } }
      );
    }
  }

  // An existing session (guest or permanent) is reused, never duplicated.
  if (req.user) {
    return {
      ...sessionPayload(req.user),
      is_anonymous: Boolean(req.user.is_anonymous),
      reused: true
    };
  }

  // The short-lived session cookie may be invalid or revoked while the signed
  // guest-link cookie still proves ownership of the same Supabase guest. Refresh
  // that link and reuse the existing row instead of creating a duplicate guest.
  const recovered = await recoverGuestFromLink(req, res);
  if (recovered) {
    return {
      ...sessionPayload(recovered),
      is_anonymous: true,
      reused: true,
      recovered: true,
      message: 'Welcome back! Your previous guest session was restored.'
    };
  }

  const { data, error } = await authClient.auth.signInAnonymously();
  if (error || !data?.user || !data?.session) throw authErrorToApi(error || {});

  const authUser = data.user;
  if (!authUser.is_anonymous) {
    throw new ApiError(502, 'AUTH_SERVICE_ERROR', 'Guest sign-in returned an unexpected account');
  }

  let profile;
  try {
    const { data: existing } = await admin
      .from('users')
      .select(USER_AUTH_COLUMNS)
      .eq('auth_user_id', authUser.id)
      .maybeSingle();
    profile = existing || (await createGuestProfile(authUser));
  } catch (err) {
    await admin.auth.admin.deleteUser(authUser.id).catch(() => {});
    throw err;
  }

  saveGuestLink(res, req, authUser.id, data.session.refresh_token);
  const loggedIn = await touchLogin(profile);
  return {
    ...sessionPayload(loggedIn),
    is_anonymous: true,
    reused: false,
    message: 'Welcome to TicTacArena! You are playing as a guest.'
  };
}

function guestState(user) {
  return {
    is_anonymous: Boolean(user?.is_anonymous),
    username: user?.username || '',
    pending_email: user?.guest_upgrade_email || null,
    pending_username: user?.guest_upgrade_username || null,
    upgraded_at: user?.guest_upgraded_at || null
  };
}

async function upgradeGuest(user, { username, email, returnTo }, req, res) {
  if (!user?.is_anonymous) {
    throw ApiError.conflict('ALREADY_PERMANENT', 'Your account is already permanent');
  }
  const normalizedEmail = normalizeEmail(email);
  if (!normalizedEmail || /@guest\.tictacarena\.invalid$/i.test(normalizedEmail)) {
    throw ApiError.badRequest('INVALID_EMAIL', 'Please enter a valid personal email address.');
  }
  const cleanUsername = normalizeUsername(username) || user.username;
  const resolvedReturn = safeReturnTo(returnTo);

  const { data: existingEmail } = await admin
    .from('users')
    .select('id')
    .eq('email', normalizedEmail)
    .maybeSingle();
  if (existingEmail && Number(existingEmail.id) !== Number(user.id)) {
    throw ApiError.conflict('EMAIL_IN_USE', 'An account with this email already exists. Sign in to that account instead.');
  }
  const existingAuthUser = await findAuthUserByEmail(normalizedEmail);
  if (existingAuthUser && String(existingAuthUser.id) !== String(user.auth_user_id)) {
    if (existingAuthUser.email_confirmed_at || existingAuthUser.confirmed_at) {
      throw ApiError.conflict('EMAIL_IN_USE', 'An account with this email already exists. Sign in to that account instead.');
    }
    throw ApiError.conflict(
      'SIGNUP_PENDING',
      'This email already has a pending verification. Check your inbox or sign in after confirming it.'
    );
  }
  if (await usernameExists(cleanUsername, { ignoreAuthUserId: user.auth_user_id })) {
    throw ApiError.conflict('USERNAME_TAKEN', 'That username is already taken');
  }

  const now = new Date().toISOString();
  const { data: pendingEmail } = await admin
    .from('signup_intents')
    .select('id, auth_user_id')
    .eq('email', normalizedEmail)
    .gte('expires_at', now);
  const { data: pendingNames } = await admin
    .from('signup_intents')
    .select('id, auth_user_id, username')
    .ilike('username', cleanUsername.replace(/[\\%_]/g, '\\$&'))
    .gte('expires_at', now);
  const conflictsWithOther =
    (pendingEmail || []).some((row) => row.auth_user_id !== user.auth_user_id) ||
    (pendingNames || []).some(
      (row) =>
        row.auth_user_id !== user.auth_user_id &&
        String(row.username || '').trim().toLowerCase() === cleanUsername.toLowerCase()
    );
  if (conflictsWithOther) {
    throw ApiError.conflict(
      'SIGNUP_PENDING',
      'A signup for this email or username is already awaiting verification. Check your inbox or resend the email.'
    );
  }

  // Acquire the live Supabase anonymous client BEFORE writing pending intent state
  // so an expired guest session fails cleanly without leaving stale pending fields.
  const { client } = await guestClient(req, res, user.auth_user_id, { pkce: false });

  // The guest's own previous reservation is replaced, never duplicated.
  await admin.from('signup_intents').delete().eq('auth_user_id', user.auth_user_id);
  const { error: intentError } = await admin.from('signup_intents').insert({
    auth_user_id: user.auth_user_id,
    username: cleanUsername,
    email: normalizedEmail,
    return_to: resolvedReturn || null
  });
  if (intentError) {
    if (intentError.code === '23505') {
      throw ApiError.conflict('EMAIL_IN_USE', 'That email or username is already reserved. Sign in to that account.');
    }
    throw new ApiError(502, 'DATABASE_ERROR', 'Could not reserve your signup');
  }

  await admin
    .from('users')
    .update({ guest_upgrade_email: normalizedEmail, guest_upgrade_username: cleanUsername })
    .eq('id', user.id);
  require('../middleware/auth').invalidateUserCache(user.id);

  const { error } = await client.auth.updateUser(
    { email: normalizedEmail },
    { emailRedirectTo: guestVerificationRedirect() }
  );
  if (error) {
    const mapped = authErrorToApi(error);
    if (mapped.code !== 'RATE_LIMITED') {
      await admin.from('signup_intents').delete().eq('auth_user_id', user.auth_user_id);
      await admin
        .from('users')
        .update({ guest_upgrade_email: null, guest_upgrade_username: null })
        .eq('id', user.id);
      require('../middleware/auth').invalidateUserCache(user.id);
    }
    if (mapped.code === 'EMAIL_IN_USE' || mapped.code === 'IDENTITY_ALREADY_LINKED') {
      throw ApiError.conflict(
        'EMAIL_IN_USE',
        'An account with this email already exists. Sign in to that account to keep your guest progress.'
      );
    }
    throw mapped;
  }

  return {
    pending: true,
    is_anonymous: true,
    email: normalizedEmail,
    username: cleanUsername,
    returnTo: resolvedReturn,
    message: 'Check your inbox to verify your email. Your guest progress stays saved.',
    retryAfter: Math.ceil(RESEND_COOLDOWN_MS / 1000),
    verificationToken: signSignupToken({
      authUserId: user.auth_user_id,
      email: normalizedEmail,
      username: cleanUsername,
      returnTo: resolvedReturn
    })
  };
}

async function verifyGuestUpgrade({ code, accessToken, verificationToken, password, returnTo }, req, res) {
  let authUser = null;
  let signedEmail = '';
  let signedUsername = '';
  let signedReturnTo = '';
  let provedOwnership = false;

  if (code) {
    const client = createPkceClient(req, res);
    const { data, error } = await client.auth.exchangeCodeForSession(String(code));
    if (!error && data?.user) {
      authUser = data.user;
      provedOwnership = true;
      clearOAuthVerifierCookie(res, req);
    } else if (!accessToken && !verificationToken) {
      throw new ApiError(401, 'INVALID_VERIFICATION_LINK', 'This verification link is invalid or has expired.');
    }
  }

  if (!authUser && accessToken) {
    const { data: tokenRes, error: tokenErr } = await admin.auth.getUser(String(accessToken));
    if (!tokenErr && tokenRes?.user) {
      authUser = tokenRes.user;
      provedOwnership = true;
    } else if (!verificationToken) {
      throw new ApiError(401, 'INVALID_VERIFICATION_LINK', 'This verification link is invalid or has expired.');
    }
  }

  if (!authUser && verificationToken) {
    const payload = verifySignupToken(verificationToken);
    signedEmail = normalizeEmail(payload.email);
    signedUsername = payload.username || '';
    signedReturnTo = safeReturnTo(payload.returnTo);
    authUser = await getAuthUserById(payload.authUserId);
  }

  if (!authUser) {
    if (!code && !accessToken && !verificationToken) {
      throw ApiError.badRequest('VERIFICATION_REQUIRED', 'A verification code or token is required');
    }
    throw ApiError.notFound('SIGNUP_NOT_FOUND', 'This verification session no longer exists. Please request a new link.');
  }

  const { data: row } = await admin
    .from('users')
    .select(USER_AUTH_COLUMNS)
    .eq('auth_user_id', authUser.id)
    .maybeSingle();
  if (!row) throw ApiError.notFound('GUEST_NOT_FOUND', 'This guest account no longer exists.');

  if (req.user && Number(req.user.id) === Number(row.id)) {
    provedOwnership = true;
  }

  const intent = await findIntent({ authUserId: authUser.id });
  const resolvedReturnTo =
    safeReturnTo(returnTo) || signedReturnTo || safeReturnTo(intent?.return_to) || '';

  if (!row.is_anonymous) {
    let canIssueSession = provedOwnership;
    if (!canIssueSession && intent && !intent.verification_used_at) {
      const { data: claimed } = await admin
        .from('signup_intents')
        .update({ verification_used_at: new Date().toISOString() })
        .eq('id', intent.id)
        .is('verification_used_at', null)
        .select('id');
      canIssueSession = Boolean(claimed?.length);
    }

    if (!canIssueSession) {
      return {
        verified: true,
        upgraded: false,
        already_upgraded: true,
        requiresLogin: true,
        email: row.email,
        username: row.username,
        returnTo: resolvedReturnTo,
        message: 'Your email is already verified and your account is active. Please sign in to continue.'
      };
    }

    const loggedIn = await touchLogin(row);
    clearGuestLink(res, req);
    return {
      verified: true,
      upgraded: true,
      already_upgraded: true,
      ...sessionPayload(loggedIn),
      returnTo: resolvedReturnTo
    };
  }

  const authRawEmail = normalizeEmail(authUser.email);
  const confirmedEmail =
    authRawEmail && !/@guest\.tictacarena\.invalid$/i.test(authRawEmail) ? authRawEmail : '';
  const pendingEmail = normalizeEmail(
    row.guest_upgrade_email || intent?.email || signedEmail || confirmedEmail
  );
  const emailConfirmed =
    Boolean(authUser.email_confirmed_at || authUser.confirmed_at) &&
    Boolean(confirmedEmail) &&
    (!pendingEmail || confirmedEmail === pendingEmail);

  if (!emailConfirmed) {
    return {
      verified: false,
      pending: true,
      email: pendingEmail || signedEmail,
      username: row.guest_upgrade_username || intent?.username || signedUsername || row.username,
      returnTo: resolvedReturnTo,
      message: 'Waiting for email verification'
    };
  }

  const finalEmail = confirmedEmail;
  const { data: emailConflict } = await admin
    .from('users')
    .select('id')
    .eq('email', finalEmail)
    .neq('id', row.id)
    .maybeSingle();
  if (emailConflict) {
    throw ApiError.conflict(
      'EMAIL_IN_USE',
      'An account with this email already exists. Sign in to that account instead.'
    );
  }

  // Require a password before flipping the guest row to permanent so the user can
  // always sign back in via password or email.
  if (!password) {
    const completionName =
      row.guest_upgrade_username || intent?.username || signedUsername || row.username;
    return {
      verified: true,
      needs_password: true,
      email: finalEmail,
      username: completionName,
      returnTo: resolvedReturnTo,
      verificationToken: signSignupToken({
        authUserId: authUser.id,
        email: finalEmail,
        username: completionName,
        returnTo: resolvedReturnTo
      }),
      message: 'Email verified! Set a password to finish converting your account.'
    };
  }

  const { error: authError } = await admin.auth.admin.updateUserById(authUser.id, {
    email: finalEmail,
    email_confirm: true,
    password
  });
  if (authError) throw authErrorToApi(authError);

  const verifiedUser = await getAuthUserById(authUser.id);
  if (!verifiedUser || verifiedUser.is_anonymous !== false || !(verifiedUser.email_confirmed_at || verifiedUser.confirmed_at)) {
    throw new ApiError(502, 'UPGRADE_NOT_CONFIRMED', 'Could not finish your account upgrade. Please try again.');
  }

  let finalUsername = row.guest_upgrade_username || intent?.username || signedUsername || row.username;
  if (await usernameExists(finalUsername, { ignoreAuthUserId: row.auth_user_id })) {
    finalUsername = row.username;
  }

  const { data: upgraded, error: updateError } = await admin
    .from('users')
    .update({
      email: finalEmail,
      username: finalUsername,
      is_anonymous: false,
      email_verified: true,
      guest_upgrade_email: null,
      guest_upgrade_username: null,
      guest_upgraded_at: new Date().toISOString()
    })
    .eq('id', row.id)
    .eq('is_anonymous', true)
    .select(USER_AUTH_COLUMNS)
    .maybeSingle();

  if (updateError) {
    if (updateError.code === '23505') {
      throw ApiError.conflict(
        'EMAIL_IN_USE',
        'This email is already used by another account. Sign in to that account instead.'
      );
    }
    throw new ApiError(502, 'DATABASE_ERROR', 'Could not finish your account upgrade. Please try again.');
  }

  if (!upgraded) {
    const { data: currentRow } = await admin
      .from('users')
      .select(USER_AUTH_COLUMNS)
      .eq('id', row.id)
      .maybeSingle();
    if (currentRow && !currentRow.is_anonymous) {
      if (provedOwnership) {
        require('../middleware/auth').invalidateUserCache(row.id);
        clearGuestLink(res, req);
        const loggedIn = await touchLogin(currentRow);
        return {
          verified: true,
          upgraded: true,
          already_upgraded: true,
          ...sessionPayload(loggedIn),
          returnTo: resolvedReturnTo
        };
      }
      return {
        verified: true,
        upgraded: false,
        already_upgraded: true,
        requiresLogin: true,
        email: currentRow.email,
        username: currentRow.username,
        returnTo: resolvedReturnTo,
        message: 'Your email is verified and your account is active. Please sign in.'
      };
    }
    throw new ApiError(502, 'DATABASE_ERROR', 'Could not finish your account upgrade. Please try again.');
  }

  if (intent) {
    try {
      await admin
        .from('signup_intents')
        .update({ verification_used_at: new Date().toISOString() })
        .eq('id', intent.id);
    } catch (_) {}
  }
  require('../middleware/auth').invalidateUserCache(row.id);
  clearGuestLink(res, req);
  const loggedIn = await touchLogin(upgraded);
  return {
    verified: true,
    upgraded: true,
    ...sessionPayload(loggedIn),
    returnTo: resolvedReturnTo
  };
}

async function guestUpgradeStatus(user) {
  return guestState(user);
}

async function resendGuestUpgrade(user, req, res) {
  if (!user?.is_anonymous) throw ApiError.conflict('ALREADY_PERMANENT', 'Your account is already permanent');
  const email = normalizeEmail(user.guest_upgrade_email);
  if (!email) throw ApiError.badRequest('NO_PENDING_UPGRADE', 'Start binding an email first.');

  const intent = await findIntent({ authUserId: user.auth_user_id });
  const now = Date.now();
  const lastSent = intent?.last_verification_sent_at
    ? new Date(intent.last_verification_sent_at).getTime()
    : 0;
  if (lastSent && now - lastSent < RESEND_COOLDOWN_MS) {
    throw resendCooldownError(Math.max(1, Math.ceil((RESEND_COOLDOWN_MS - (now - lastSent)) / 1000)));
  }

  const { client } = await guestClient(req, res, user.auth_user_id, { pkce: false });
  const { error } = await client.auth.updateUser(
    { email },
    { emailRedirectTo: guestVerificationRedirect() }
  );
  if (error) throw authErrorToApi(error);

  if (intent) {
    await admin
      .from('signup_intents')
      .update({ last_verification_sent_at: new Date().toISOString() })
      .eq('id', intent.id);
  }

  const resolvedReturn = safeReturnTo(intent?.return_to);
  return {
    sent: true,
    email,
    retryAfter: Math.ceil(RESEND_COOLDOWN_MS / 1000),
    returnTo: resolvedReturn,
    verificationToken: signSignupToken({
      authUserId: user.auth_user_id,
      email,
      username: user.guest_upgrade_username || user.username,
      returnTo: resolvedReturn
    })
  };
}

function frontendOriginFor(req, returnUrl) {
  let frontendOrigin = env.siteUrl;
  const raw = returnUrl || req.query?.return_url || req.query?.redirect_to || req.query?.origin;
  if (raw) {
    try {
      const parsed = new URL(raw);
      if (originAllowed(parsed.origin)) frontendOrigin = parsed.origin;
    } catch (_) {}
  } else if (req.headers?.referer) {
    try {
      const parsed = new URL(req.headers.referer);
      if (originAllowed(parsed.origin)) frontendOrigin = parsed.origin;
    } catch (_) {}
  }
  const backendBase = oauthBase(req);
  if (!env.serveFrontend && frontendOrigin === backendBase) frontendOrigin = env.siteUrl;
  return frontendOrigin;
}

const GUEST_RETURN_COOKIE = 'tta_guest_return';

function saveGuestReturn(res, req, value) {
  const signed = sign({ purpose: 'guest_return', value: safeReturnTo(value) }, '10m');
  setNamedCookie(res, GUEST_RETURN_COOKIE, signed, 10 * 60 * 1000, req);
}

function readGuestReturn(req) {
  const signed = req?.cookies?.[GUEST_RETURN_COOKIE];
  if (!signed) return '';
  try {
    const payload = verify(signed);
    if (payload.purpose !== 'guest_return') return '';
    return safeReturnTo(payload.value);
  } catch (_) {
    return '';
  }
}

async function guestGoogleStart(user, req, res) {
  if (!user?.is_anonymous) {
    throw ApiError.conflict('ALREADY_PERMANENT', 'Your account is already permanent');
  }
  const frontendOrigin = frontendOriginFor(req, req.query?.return_url);
  setOriginCookie(res, frontendOrigin, req);
  saveGuestReturn(res, req, req.query?.next || req.query?.return_to || '');

  const { client } = await guestClient(req, res, user.auth_user_id, { pkce: true });
  const { data, error } = await client.auth.linkIdentity({
    provider: 'google',
    options: {
      redirectTo: `${oauthBase(req)}/api/auth/guest/google/callback`,
      skipBrowserRedirect: true,
      queryParams: { prompt: 'select_account' }
    }
  });
  if (error || !data?.url) {
    console.warn('[auth] guest google link failed:', error?.message);
    const mapped = error ? authErrorToApi(error) : null;
    if (mapped && (mapped.code === 'MANUAL_LINKING_DISABLED' || mapped.code === 'IDENTITY_ALREADY_LINKED')) {
      throw mapped;
    }
    throw new ApiError(
      503,
      'GOOGLE_LINK_UNAVAILABLE',
      'Google linking is not available right now. Use email to keep your guest progress.'
    );
  }
  return data.url;
}

async function guestGoogleCallback(req, res) {
  let startedFrom = readOriginCookie(req) || env.siteUrl;
  if (!originAllowed(startedFrom)) startedFrom = env.siteUrl;
  const returnTo = readGuestReturn(req);
  const fail = (reason, code = 'google_link_failed') => {
    console.warn('[auth] guest google link failed:', reason);
    clearOAuthVerifierCookie(res, req);
    clearOriginCookie(res, req);
    clearNamedCookie(res, GUEST_RETURN_COOKIE, req);
    return {
      ok: false,
      redirectTo: `${startedFrom}/pages/signup.html?error=${encodeURIComponent(code)}&next=${encodeURIComponent(returnTo)}`
    };
  };

  const link = readGuestLink(req);
  if (!link?.authUserId) return fail('guest link cookie missing', 'guest_session_expired');

  const code = String(req.query.code || '');
  if (!code) return fail('callback reached without an authorization code');

  const client = createPkceClient(req, res);
  const { data, error } = await client.auth.exchangeCodeForSession(code);
  if (error || !data?.user) return fail(error?.message || 'code exchange returned no user');
  if (String(data.user.id) !== String(link.authUserId)) {
    return fail('linked session belongs to a different user');
  }
  if (data.user.is_anonymous !== false) {
    return fail('identity linking did not make the user permanent');
  }

  const { data: row } = await admin
    .from('users')
    .select(USER_AUTH_COLUMNS)
    .eq('auth_user_id', link.authUserId)
    .maybeSingle();
  if (!row || !row.is_anonymous) return fail('guest profile not found');

  const email = normalizeEmail(data.user.email) || row.email;
  const { data: upgraded, error: updateError } = await admin
    .from('users')
    .update({
      email,
      is_anonymous: false,
      email_verified: true,
      guest_upgrade_email: null,
      guest_upgrade_username: null,
      guest_upgraded_at: new Date().toISOString()
    })
    .eq('id', row.id)
    .select(USER_AUTH_COLUMNS)
    .maybeSingle();
  if (updateError || !upgraded) {
    if (updateError?.code === '23505') return fail('google email already in use', 'identity_linked');
    return fail(updateError?.message || 'profile update failed');
  }

  require('../middleware/auth').invalidateUserCache(row.id);
  await admin.from('signup_intents').delete().eq('auth_user_id', row.auth_user_id);
  clearOAuthVerifierCookie(res, req);
  clearOriginCookie(res, req);
  clearNamedCookie(res, GUEST_RETURN_COOKIE, req);
  clearGuestLink(res, req);

  const loggedIn = await touchLogin(upgraded);
  return {
    ok: true,
    sessionToken: signSession(loggedIn),
    redirectTo: `${startedFrom}${returnTo || '/pages/dashboard.html?welcome=1'}`
  };
}

async function assertAccountActive(user) {
  if (!user?.is_banned) return user;
  const cleared = await banService.clearExpiredBan(user);
  banService.assertNotBanned(cleared);
  return cleared;
}

/**
 * Ban status for the dedicated ban screen. It reads the session token without
 * enforcing the ban, so a blocked player can see the reason and watch for an
 * unban or a temporary ban expiry. No other account data is returned.
 */
async function banStatusFor(token) {
  if (!token) return { authenticated: false, banned: false };
  let payload = null;
  try {
    payload = verify(String(token));
  } catch (_) {
    return { authenticated: false, banned: false };
  }
  if (!payload || payload.purpose !== 'session') return { authenticated: false, banned: false };

  const userId = Number(payload.sub);
  if (!Number.isInteger(userId) || userId <= 0) return { authenticated: false, banned: false };

  const { data } = await admin
    .from('users')
    .select(banService.BAN_COLUMNS)
    .eq('id', userId)
    .maybeSingle();
  if (!data) return { authenticated: false, banned: false };

  if (banService.banInfo(data)) {
    return {
      authenticated: true,
      banned: true,
      username: data.username,
      ban: banService.banInfo(data)
    };
  }

  const cleared = await banService.clearExpiredBan(data);
  if (data.is_banned && !banService.banInfo(cleared)) {
    require('../middleware/auth').invalidateUserCache(data.id);
    return { authenticated: true, banned: false, restored: true, username: data.username };
  }
  return { authenticated: true, banned: false, username: data.username };
}

async function touchLogin(user) {
  const today = new Date().toISOString().slice(0, 10);
  const last = user.last_login_date ? String(user.last_login_date) : null;
  let streak = Number(user.login_streak || 0);
  if (last === today) {
    streak = Math.max(1, streak);
  } else {
    const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    streak = last === yesterday ? streak + 1 : 1;
  }

  const streaksEnabled = await require('./featureFlag.service').enabled('daily_streaks');
  const { data, error } = await admin
    .from('users')
    .update({
      is_online: true,
      last_seen: new Date().toISOString(),
      last_login_date: today,
      login_streak: streaksEnabled ? streak : Number(user.login_streak || 0)
    })
    .eq('id', user.id)
    .select(USER_AUTH_COLUMNS)
    .single();
  if (error) return user;
  return data;
}

function sessionPayload(user) {
  const { applyAccessContext } = require('../middleware/auth');
  const enriched = applyAccessContext({ ...user });
  return {
    user: sessionUser(enriched),
    sessionToken: signSession(enriched)
  };
}

async function signup({ username, email, password }) {
  await cleanupExpiredIntents();
  const cleanUsername = normalizeUsername(username);
  const normalizedEmail = normalizeEmail(email);

  if (cleanUsername.length < 3) {
    throw ApiError.badRequest('INVALID_USERNAME', 'Username must be at least 3 characters');
  }

  const { data: existingEmail } = await admin
    .from('users')
    .select('id')
    .eq('email', normalizedEmail)
    .maybeSingle();
  if (existingEmail) throw ApiError.conflict('EMAIL_IN_USE', 'An account with this email already exists');

  if (await usernameExists(cleanUsername)) {
    throw ApiError.conflict('USERNAME_TAKEN', 'That username is already taken');
  }

  const pendingSince = new Date().toISOString();
  const { data: pendingEmail } = await admin
    .from('signup_intents')
    .select('id')
    .eq('email', normalizedEmail)
    .gte('expires_at', pendingSince)
    .limit(1);
  const { data: pendingNames } = await admin
    .from('signup_intents')
    .select('id, username')
    .ilike('username', cleanUsername.replace(/[\\%_]/g, '\\$&'))
    .gte('expires_at', pendingSince);
  const pendingUsername = (pendingNames || []).some(
    (row) => String(row.username || '').trim().toLowerCase() === cleanUsername.toLowerCase()
  );
  if (pendingEmail?.length || pendingUsername) {
    throw ApiError.conflict(
      'SIGNUP_PENDING',
      'A signup for this email or username is already awaiting verification. Check your inbox or resend the email.'
    );
  }

  const { data, error } = await authClient.auth.signUp({
    email: normalizedEmail,
    password,
    options: {
      data: { username: cleanUsername },
      emailRedirectTo: verificationRedirect()
    }
  });

  if (error) throw authErrorToApi(error);

  const authUser = data.user;
  if (!authUser) {
    throw new ApiError(502, 'AUTH_SERVICE_ERROR', 'Could not create your account');
  }

  if (Array.isArray(authUser.identities) && authUser.identities.length === 0) {
    throw ApiError.conflict('EMAIL_IN_USE', 'An account with this email already exists');
  }

  const { error: intentError } = await admin.from('signup_intents').insert({
    auth_user_id: authUser.id,
    username: cleanUsername,
    email: normalizedEmail
  });

  if (intentError) {
    try {
      await admin.auth.admin.deleteUser(authUser.id);
    } catch (_) {}
    if (intentError.code === '23505') {
      throw ApiError.conflict('USERNAME_TAKEN', 'That username is already reserved');
    }
    throw new ApiError(502, 'DATABASE_ERROR', 'Could not reserve your signup');
  }

  if (authUser.email_confirmed_at || data.session) {
    console.error(
      '[auth] Supabase auto-confirmed a new signup. Enable Authentication > Providers > Email > Confirm email.'
    );
    try {
      await admin.auth.admin.deleteUser(authUser.id);
    } catch (_) {}
    await admin.from('signup_intents').delete().eq('auth_user_id', authUser.id);
    throw new ApiError(
      503,
      'EMAIL_VERIFICATION_UNAVAILABLE',
      'Email verification is temporarily unavailable. Please try again later.'
    );
  }

  return {
    verified: false,
    email: normalizedEmail,
    username: cleanUsername,
    message: 'Check your inbox to verify your email before signing in.',
    retryAfter: Math.ceil(RESEND_COOLDOWN_MS / 1000),
    verificationToken: signSignupToken({
      authUserId: authUser.id,
      email: normalizedEmail,
      username: cleanUsername
    })
  };
}

async function verificationStatus({ verificationToken, accessToken, email: rawEmail }) {
  let authUser = null;
  let email = '';
  let username = '';
  // An email address is a lookup key, not proof of inbox control: this branch
  // may report status but must never provision a profile or mint a session.
  const emailOnly = !verificationToken && !accessToken && Boolean(rawEmail);

  if (verificationToken) {
    const payload = verifySignupToken(verificationToken);
    authUser = await getAuthUserById(payload.authUserId);
    email = normalizeEmail(authUser?.email || payload.email);
    username = payload.username || '';
  } else if (accessToken) {
    const { data: userRes, error } = await authClient.auth.getUser(accessToken);
    if (error || !userRes?.user) {
      throw ApiError.unauthorized('INVALID_TOKEN', 'Verification token invalid or expired');
    }
    authUser = userRes.user;
    email = normalizeEmail(authUser.email);
    username = authUser.user_metadata?.username || '';
  } else if (rawEmail) {
    email = normalizeEmail(rawEmail);
    const intent = await findIntent({ email });
    if (intent?.auth_user_id) authUser = await getAuthUserById(intent.auth_user_id);
    if (!authUser) authUser = await findAuthUserByEmail(email);
    username = intent?.username || authUser?.user_metadata?.username || '';
  }

  if (!authUser) {
    if (emailOnly) {
      return {
        verified: false,
        email,
        message: 'Waiting for email verification'
      };
    }
    throw ApiError.notFound('SIGNUP_NOT_FOUND', 'This signup no longer exists. Please sign up again.');
  }

  if (emailOnly) {
    return {
      verified: Boolean(authUser.email_confirmed_at),
      email,
      message: authUser.email_confirmed_at
        ? 'This email is already verified. Please sign in to continue.'
        : 'Waiting for email verification'
    };
  }

  if (!authUser.email_confirmed_at) {
    return {
      verified: false,
      email,
      username,
      message: 'Waiting for email verification'
    };
  }

  const { data: existing } = await admin
    .from('users')
    .select('id, username, email_verified')
    .eq('auth_user_id', authUser.id)
    .maybeSingle();
  if (existing?.email_verified) {
    return {
      verified: true,
      already_verified: true,
      email,
      username: existing.username || username,
      message: 'This email is already verified. Please sign in.'
    };
  }

  const intent = await findIntent({ authUserId: authUser.id, email });
  let intentId = null;
  if (intent) {
    const { data: claimed } = await admin
      .from('signup_intents')
      .update({ verification_used_at: new Date().toISOString() })
      .eq('id', intent.id)
      .is('verification_used_at', null)
      .select('id');
    if (!claimed?.length) {
      return {
        verified: true,
        already_verified: true,
        email,
        username,
        message: 'This verification link has already been used. Please sign in.'
      };
    }
    intentId = intent.id;
  }

  try {
    const user = await ensurePublicUser(authUser, username);
    await assertAccountActive(user);
    const loggedIn = await touchLogin(user);
    return {
      verified: true,
      message: 'Email verified successfully.',
      ...sessionPayload(loggedIn)
    };
  } catch (error) {
    if (intentId) {
      try {
        await admin
          .from('signup_intents')
          .update({ verification_used_at: null })
          .eq('id', intentId);
      } catch (_) {}
    }
    throw error;
  }
}

function unverifiedLoginError({ authUser, email, username, message }) {
  return new ApiError(
    403,
    'EMAIL_NOT_VERIFIED',
    message || 'Please verify your email before signing in.',
    {
      email,
      username: username || '',
      verificationToken: signSignupToken({
        authUserId: authUser.id,
        email,
        username: username || ''
      }),
      retryAfter: Math.ceil(RESEND_COOLDOWN_MS / 1000)
    }
  );
}

function resendCooldownError(seconds) {
  return new ApiError(
    429,
    'RESEND_COOLDOWN',
    `Please wait ${seconds} second${seconds === 1 ? '' : 's'} before requesting another email.`,
    { retryAfter: seconds }
  );
}

async function resendVerification({ verificationToken, email: rawEmail }) {
  let authUser = null;
  let email = '';
  if (verificationToken) {
    const payload = verifySignupToken(verificationToken);
    authUser = await getAuthUserById(payload.authUserId);
    email = normalizeEmail(authUser?.email || payload.email);
  } else if (rawEmail) {
    email = normalizeEmail(rawEmail);
    const intent = await findIntent({ email });
    if (intent?.auth_user_id) authUser = await getAuthUserById(intent.auth_user_id);
    if (!authUser) authUser = await findAuthUserByEmail(email);
  }

  if (!authUser) {
    return { sent: true, email: normalizeEmail(rawEmail || ''), retryAfter: Math.ceil(RESEND_COOLDOWN_MS / 1000) };
  }
  email = normalizeEmail(authUser.email || email);
  if (authUser.email_confirmed_at) {
    return {
      sent: false,
      verified: true,
      email,
      message: 'This email is already verified. You can sign in now.'
    };
  }

  const intent = await findIntent({ authUserId: authUser.id, email });
  const now = Date.now();
  const lastSent = Math.max(
    intent?.last_verification_sent_at ? new Date(intent.last_verification_sent_at).getTime() : 0,
    authUser.confirmation_sent_at ? new Date(authUser.confirmation_sent_at).getTime() : 0
  );
  if (lastSent && now - lastSent < RESEND_COOLDOWN_MS) {
    throw resendCooldownError(Math.max(1, Math.ceil((RESEND_COOLDOWN_MS - (now - lastSent)) / 1000)));
  }

  if (intent) {
    const cutoff = new Date(now - RESEND_COOLDOWN_MS).toISOString();
    const { data: claimed, error: claimError } = await admin
      .from('signup_intents')
      .update({ last_verification_sent_at: new Date(now).toISOString() })
      .eq('id', intent.id)
      .lt('last_verification_sent_at', cutoff)
      .select('id');
    if (claimError) throw new ApiError(502, 'DATABASE_ERROR', 'Could not prepare a new verification email');
    if (!claimed?.length) throw resendCooldownError(Math.ceil(RESEND_COOLDOWN_MS / 1000));
  }

  const { error } = await authClient.auth.resend({
    type: 'signup',
    email,
    options: { emailRedirectTo: verificationRedirect() }
  });
  if (error) {
    if (intent) {
      await admin
        .from('signup_intents')
        .update({ last_verification_sent_at: intent.last_verification_sent_at })
        .eq('id', intent.id);
    }
    throw authErrorToApi(error);
  }
  return { sent: true, email, retryAfter: Math.ceil(RESEND_COOLDOWN_MS / 1000) };
}

async function login({ email, password, switchGuest }, currentUser, req, res) {
  const normalizedEmail = normalizeEmail(email);
  const { data, error } = await authClient.auth.signInWithPassword({
    email: normalizedEmail,
    password
  });

  if (error) {
    if (/email not confirmed/i.test(String(error.message))) {
      const intent = await findIntent({ email: normalizedEmail });
      let authUser = intent?.auth_user_id
        ? await getAuthUserById(intent.auth_user_id)
        : null;
      if (!authUser) authUser = await findAuthUserByEmail(normalizedEmail);
      if (!authUser) throw authErrorToApi(error);
      const username = intent?.username || authUser.user_metadata?.username || '';
      throw unverifiedLoginError({ authUser, email: normalizedEmail, username });
    }
    throw authErrorToApi(error);
  }

  const authUser = data.user;
  if (!authUser) throw ApiError.unauthorized('INVALID_CREDENTIALS', 'Incorrect email or password');
  if (!authUser.email_confirmed_at) {
    const username = authUser.user_metadata?.username || '';
    throw unverifiedLoginError({ authUser, email: normalizedEmail, username });
  }

  const user = await ensurePublicUser(authUser, authUser.user_metadata?.username);
  if (user.email_verified !== true) {
    throw unverifiedLoginError({
      authUser,
      email: normalizedEmail,
      username: user.username || authUser.user_metadata?.username || ''
    });
  }
  try {
    await assertAccountActive(user);
  } catch (error) {
    // Blocked before a session exists. A short support-only cookie lets the
    // ban screen open the player's existing support conversation.
    if (error?.code === 'ACCOUNT_BANNED') {
      setNamedCookie(res, SUPPORT_COOKIE, signSupportToken(user), SUPPORT_MAX_AGE, req);
    }
    throw error;
  }
  await require('./restriction.service').assertAllowed(user.id, 'login');

  // Switching from a guest session is explicit. The guest row and its data
  // stay untouched; only the active session changes.
  if (currentUser?.is_anonymous && !switchGuest) {
    throw new ApiError(
      409,
      'GUEST_SESSION_ACTIVE',
      'You are playing as a guest on this device. Signing in to an existing account will switch your session.',
      {
        guest: guestState(currentUser),
        email: normalizedEmail
      }
    );
  }

  const loggedIn = await touchLogin(user);
  if (currentUser?.is_anonymous) clearGuestLink(res, req);
  return {
    verified: true,
    ...sessionPayload(loggedIn),
    guest_switched: Boolean(currentUser?.is_anonymous),
    guest_username: currentUser?.is_anonymous ? currentUser.username : null
  };
}

async function forgotPassword({ email }) {
  const normalizedEmail = normalizeEmail(email);
  const { error } = await authClient.auth.resetPasswordForEmail(normalizedEmail, {

    redirectTo: `${env.siteUrl}/pages/reset.html`
  });
  if (error && !/rate limit/i.test(String(error.message))) {
    console.warn('[auth] resetPasswordForEmail:', error.message);
  }
  return { sent: true };
}

async function resetPassword({ accessToken, password }) {
  const { data, error } = await authClient.auth.getUser(accessToken);
  if (error || !data?.user) {
    throw ApiError.unauthorized('INVALID_RESET_TOKEN', 'This reset link is invalid or has expired');
  }
  const { error: updateError } = await admin.auth.admin.updateUserById(data.user.id, { password });
  if (updateError) throw authErrorToApi(updateError);

  const { data: updated } = await admin
    .from('users')
    .update({ session_invalid_before: sessionEpoch() })
    .eq('auth_user_id', data.user.id)
    .select('id');
  for (const row of updated || []) {
    require('../middleware/auth').invalidateUserCache(row.id);
  }
  return { reset: true };
}

function sessionEpoch() {
  return new Date(Math.floor(Date.now() / 1000) * 1000).toISOString();
}

function createPkceClient(req, res) {
  let store = {};
  // The Supabase session lives in memory for this request only. Only the PKCE
  // code verifier is persisted in the signed cookie, so it survives the email
  // round trip without the browser ever holding a Supabase session.
  const memory = new Map();
  const signed = req.cookies?.[OAUTH_COOKIE];
  if (signed) {
    try {
      const payload = verify(signed);
      if (payload.purpose === 'oauth_exchange') {
        if (payload.store && typeof payload.store === 'object') {
          store = payload.store;
        } else if (payload.value) {
          store['default'] = payload.value;
        }
      }
    } catch (_) {}
  }

  const storage = {
    getItem(key) {
      if (memory.has(key)) return memory.get(key);
      if (!PKCE_STORAGE_KEY.test(String(key))) return null;
      if (store[key] !== undefined) return store[key];
      if (key.endsWith('-code-verifier')) {
        return store[key] || store['default'] || Object.values(store)[0] || null;
      }
      return null;
    },
    setItem(key, value) {
      memory.set(key, value);
      if (!PKCE_STORAGE_KEY.test(String(key))) return;
      store[key] = value;
      store['default'] = value;
      const signedValue = sign({ store, value, purpose: 'oauth_exchange' }, '10m');
      res.cookie(OAUTH_COOKIE, signedValue, cookieOptions(10 * 60 * 1000, req));
    },
    removeItem(key) {
      memory.delete(key);
      if (!PKCE_STORAGE_KEY.test(String(key))) return;
      delete store[key];
      if (!Object.keys(store).length) {
        clearOAuthVerifierCookie(res, req);
      } else {
        const signedValue = sign({ store, purpose: 'oauth_exchange' }, '10m');
        res.cookie(OAUTH_COOKIE, signedValue, cookieOptions(10 * 60 * 1000, req));
      }
    }
  };

  return createClient(env.supabaseUrl, env.supabaseAnonKey, {
    auth: {
      flowType: 'pkce',
      storage,
      persistSession: true,
      autoRefreshToken: false,
      detectSessionInUrl: false
    }
  });
}

async function googleStart(req, res) {
  // A guest who chooses Google is upgrading in place, not signing in to a
  // second account. `switch=1` is the explicit opt-out used by the login page.
  if (req.user?.is_anonymous && String(req.query?.switch || '') !== '1') {
    return guestGoogleStart(req.user, req, res);
  }
  const backendBase = oauthBase(req);

  let frontendOrigin = env.siteUrl;
  const returnParam = req.query?.return_url || req.query?.redirect_to || req.query?.origin;
  if (returnParam) {
    try {
      const parsed = new URL(returnParam);
      if (originAllowed(parsed.origin)) frontendOrigin = parsed.origin;
    } catch (_) {}
  } else {
    const referer = req.headers?.referer;
    if (referer) {
      try {
        const parsed = new URL(referer);
        if (originAllowed(parsed.origin)) frontendOrigin = parsed.origin;
      } catch (_) {}
    }
  }

  if (!env.serveFrontend && frontendOrigin === backendBase) {
    frontendOrigin = env.siteUrl;
  }
  setOriginCookie(res, frontendOrigin, req);

  const client = createPkceClient(req, res);
  const { data, error } = await client.auth.signInWithOAuth({
    provider: 'google',
    options: {
      redirectTo: `${backendBase}/api/auth/google/callback`,
      skipBrowserRedirect: true,
      queryParams: { prompt: 'select_account' }
    }
  });
  if (error || !data?.url) {
    console.warn('[auth] google start failed:', error?.message);
    clearOriginCookie(res, req);
    return `${frontendOrigin}/pages/login.html?error=google_unavailable`;
  }
  return data.url;
}

async function googleCallback(req, res) {
  const backendBase = oauthBase(req);
  let startedFrom = readOriginCookie(req) || env.siteUrl;
  if (!originAllowed(startedFrom)) startedFrom = env.siteUrl;
  if (startedFrom === backendBase) {
    startedFrom = env.siteUrl;
  }

  const code = String(req.query.code || '');
  const fail = (reason) => {
    console.warn('[auth] google sign-in failed:', reason);
    clearOAuthVerifierCookie(res, req);
    clearOriginCookie(res, req);
    return { ok: false, redirectTo: `${startedFrom}/pages/login.html?error=google_failed` };
  };

  if (!code) return fail('callback reached without an authorization code');

  const client = createPkceClient(req, res);
  const { data, error } = await client.auth.exchangeCodeForSession(code);
  if (error || !data?.user) return fail(error?.message || 'code exchange returned no user');

  let loggedIn;
  let user;
  try {
    user = await ensurePublicUser(data.user, data.user.user_metadata?.full_name);
    await assertAccountActive(user);
    await require('./restriction.service').assertAllowed(user.id, 'login');
    loggedIn = await touchLogin(user);
  } catch (exchangeError) {
    if (exchangeError?.code === 'ACCOUNT_BANNED') {
      setNamedCookie(res, SUPPORT_COOKIE, signSupportToken(user), SUPPORT_MAX_AGE, req);
      const ban = exchangeError.details?.ban || {};
      const params = new URLSearchParams();
      if (exchangeError.details?.ban?.username) params.set('u', exchangeError.details.ban.username);
      if (ban.reason) params.set('reason', ban.reason);
      if (ban.banned_until) params.set('until', ban.banned_until);
      if (ban.permanent) params.set('permanent', '1');
      return { ok: false, redirectTo: `${startedFrom}/pages/banned.html?${params.toString()}` };
    }
    return fail(`profile provisioning failed: ${exchangeError?.message || exchangeError}`);
  }

  clearOAuthVerifierCookie(res, req);
  clearOriginCookie(res, req);
  return {
    ok: true,
    user: loggedIn,
    sessionToken: signSession(loggedIn),
    redirectTo: `${startedFrom}/pages/dashboard.html?welcome=1`
  };
}

async function meMeta(user) {
  const authUser = await getAuthUserById(user.auth_user_id);
  const { applyAccessContext } = require('../middleware/auth');
  const enriched = applyAccessContext({ ...user });
  return {
    linkedProviders: authUser ? providersForAuthUser(authUser) : [],
    guest: guestState(enriched)
  };
}

async function me(user) {
  const { applyAccessContext } = require('../middleware/auth');
  const authUser = await getAuthUserById(user.auth_user_id);
  const enriched = applyAccessContext({ ...user });
  return {
    user: sessionUser(enriched),
    linkedProviders: authUser ? providersForAuthUser(authUser) : [],
    guest: guestState(enriched)
  };
}

/** Revoke every outstanding session JWT for this account (logout). */
async function revokeSessions(userId) {
  const { data } = await admin
    .from('users')
    .update({ session_invalid_before: sessionEpoch() })
    .eq('id', userId)
    .select('id');
  if (Array.isArray(data) && data.length) {
    require('../middleware/auth').invalidateUserCache(userId);
  }
}

async function changePassword(user, { currentPassword, newPassword }) {
  const { data, error } = await authClient.auth.signInWithPassword({
    email: user.email,
    password: currentPassword
  });
  if (error || !data?.user) {
    throw ApiError.badRequest('INVALID_PASSWORD', 'Your current password is incorrect');
  }
  const { error: updateError } = await admin.auth.admin.updateUserById(user.auth_user_id, {
    password: newPassword
  });
  if (updateError) throw authErrorToApi(updateError);

  const { data: refreshed } = await admin
    .from('users')
    .update({ session_invalid_before: sessionEpoch() })
    .eq('id', user.id)
    .select(USER_AUTH_COLUMNS)
    .maybeSingle();

  require('../middleware/auth').invalidateUserCache(user.id);
  return { changed: true, user: refreshed || user };
}

async function deleteAccount(user, { password, confirm } = {}) {
  if (user.auth_user_id) {
    const authUser = await getAuthUserById(user.auth_user_id);
    const providers = providersForAuthUser(authUser);
    const hasPassword = providers.includes('email');

    if (hasPassword) {
      if (!password) {
        throw ApiError.badRequest('PASSWORD_REQUIRED', 'Enter your password to delete your account');
      }
      const { error } = await authClient.auth.signInWithPassword({
        email: user.email,
        password
      });
      if (error) throw ApiError.unauthorized('INVALID_PASSWORD', 'Your password is incorrect');
    } else if (String(confirm || '').trim().toLowerCase() !== String(user.username || '').toLowerCase()) {
      throw ApiError.badRequest('CONFIRMATION_REQUIRED', 'Type your username to confirm deletion');
    }

    const { error: deleteError } = await admin.auth.admin.deleteUser(user.auth_user_id);
    if (deleteError) throw new ApiError(502, 'AUTH_SERVICE_ERROR', 'Could not delete your account');
  } else {
    await admin.from('users').delete().eq('id', user.id);
  }
  require('../middleware/auth').invalidateUserCache(user.id);
  return { deleted: true };
}

module.exports = {
  signup,
  banStatusFor,
  verificationStatus,
  resendVerification,
  login,
  forgotPassword,
  resetPassword,
  googleStart,
  googleCallback,
  me,
  meMeta,
  revokeSessions,
  changePassword,
  deleteAccount,
  startGuest,
  recoverGuestFromLink,
  upgradeGuest,
  verifyGuestUpgrade,
  resendGuestUpgrade,
  guestUpgradeStatus,
  guestGoogleStart,
  guestGoogleCallback,
  safeReturnTo,
  clearGuestLink,
  normalizeUsername,
  uniqueUsername,
  ensurePublicUser,
  touchLogin,
  sessionPayload,
  authErrorToApi
};
