'use strict';

const authService = require('../services/auth.service');
const userService = require('../services/user.service');
const statsService = require('../services/stats.service');
const presence = require('../socket/presence');
const { setSessionCookie, clearSessionCookie } = require('../utils/cookies');
const { signSession } = require('../utils/jwt');
const { invalidateUserCache, applyAccessContext } = require('../middleware/auth');
const { sessionUser, minimalSessionUser } = require('../utils/mappers');
const loginGuard = require('../utils/loginGuard');
const env = require('../config/env');

function publicResult(result) {
  if (!result || !result.sessionToken) return result;

  const { sessionToken, ...rest } = result;
  // Login/signup/guest flows redirect straight to the dashboard, which loads
  // the full account snapshot. Keep the hand-off payload to the shell fields.
  if (rest.user) rest.user = minimalSessionUser(rest.user);
  return rest;
}

async function signup(req, res) {
  const result = await authService.signup(req.body);
  if (result.verified) setSessionCookie(res, result.sessionToken, req);
  res.status(201).json(publicResult(result));
}

async function verificationStatus(req, res) {
  const result = await authService.verificationStatus(req.body);

  if (result.verified && result.sessionToken) setSessionCookie(res, result.sessionToken, req);
  res.json(publicResult(result));
}

async function resendVerification(req, res) {
  res.json(await authService.resendVerification(req.body));
}

async function login(req, res) {
  const guardKey = loginGuard.keyOf(req.body?.email, req.ip);
  loginGuard.assertAllowed(guardKey);

  let result;
  try {
    result = await authService.login(req.body, req.user, req, res);
  } catch (error) {
    if (error.code === 'INVALID_CREDENTIALS') loginGuard.recordFailure(guardKey);
    throw error;
  }

  loginGuard.clear(guardKey);
  if (result.verified) setSessionCookie(res, result.sessionToken, req);
  res.json(publicResult(result));
}

async function logout(req, res) {
  clearSessionCookie(res, req);
  authService.clearGuestLink(res, req);
  if (req.user) {
    invalidateUserCache(req.user.id);
    await userService.setOnline(req.user.id, false);
    await authService.revokeSessions(req.user.id);
    presence.disconnectUser(req.user.id);
  }
  statsService.invalidateCache();
  res.json({ message: 'Signed out' });
}

async function forgotPassword(req, res) {
  res.json(await authService.forgotPassword(req.body));
}

async function resetPassword(req, res) {
  res.json(await authService.resetPassword(req.body));
}

async function googleStart(req, res) {
  const url = await authService.googleStart(req, res);
  res.redirect(url);
}

async function googleCallback(req, res) {
  const result = await authService.googleCallback(req, res);

  if (!result || !result.ok || !result.sessionToken) {
    return res.redirect(result?.redirectTo || `${env.siteUrl}/pages/login.html?error=google_failed`);
  }
  setSessionCookie(res, result.sessionToken, req);
  res.redirect(result.redirectTo || `${env.siteUrl}/pages/dashboard.html?welcome=1`);
}

async function me(req, res) {
  if (req.query?.minimal === '1') {
    return res.json({ user: minimalSessionUser(req.user) });
  }
  if (req.query?.meta === '1') {
    return res.json(await authService.meMeta(req.user));
  }
  const [data, extras] = await Promise.all([
    authService.me(req.user),
    userService.me(req.user)
  ]);
  return res.json({ ...data, user: extras.user, equipped: extras.equipped });
}

async function session(req, res) {
  let user = req.user;
  if (!user) {
    try {
      const recovered = await authService.recoverGuestFromLink(req, res);
      if (recovered) {
        user = applyAccessContext({ ...recovered });
        setSessionCookie(res, signSession(user), req);
      }
    } catch (_) {
      user = null;
    }
  }
  if (!user) {
    return res.json({ authenticated: false, user: null });
  }
  if (req.query?.minimal === '1') {
    return res.json({ authenticated: true, user: minimalSessionUser(user) });
  }
  const [data, extras] = await Promise.all([
    authService.me(user),
    userService.me(user)
  ]);
  return res.json({ authenticated: true, ...data, user: extras.user, equipped: extras.equipped });
}

/**
 * Returns only the ban state of the session token's own account. It works
 * without passing the account gate so the banned screen can refresh itself and
 * detect an unban or a temporary ban that has expired.
 */
async function banStatus(req, res) {
  const token = req.cookies?.[env.sessionCookie] || null;
  res.json(await authService.banStatusFor(token));
}

async function changePassword(req, res) {
  const result = await authService.changePassword(req.user, req.body);

  if (result?.user) setSessionCookie(res, signSession(result.user), req);
  res.json({ changed: true });
}

async function deleteAccount(req, res) {
  const result = await authService.deleteAccount(req.user, req.body);
  clearSessionCookie(res, req);
  authService.clearGuestLink(res, req);
  res.json(result);
}

async function startGuest(req, res) {
  const result = await authService.startGuest(req, res);
  if (result.sessionToken) setSessionCookie(res, result.sessionToken, req);
  res.status(result.reused ? 200 : 201).json(publicResult(result));
}

async function upgradeGuest(req, res) {
  res.json(await authService.upgradeGuest(req.user, req.body, req, res));
}

async function verifyGuestUpgrade(req, res) {
  const result = await authService.verifyGuestUpgrade(req.body, req, res);
  if (result.upgraded && result.sessionToken) setSessionCookie(res, result.sessionToken, req);
  res.json(publicResult(result));
}

async function resendGuestUpgrade(req, res) {
  res.json(await authService.resendGuestUpgrade(req.user, req, res));
}

async function guestStatus(req, res) {
  res.json(await authService.guestUpgradeStatus(req.user));
}

async function guestGoogleStart(req, res) {
  const url = await authService.guestGoogleStart(req.user, req, res);
  res.redirect(url);
}

async function guestGoogleCallback(req, res) {
  const result = await authService.guestGoogleCallback(req, res);
  if (!result || !result.ok || !result.sessionToken) {
    return res.redirect(result?.redirectTo || `${env.siteUrl}/pages/signup.html?error=google_link_failed`);
  }
  setSessionCookie(res, result.sessionToken, req);
  res.redirect(result.redirectTo);
}

module.exports = {
  signup,
  verificationStatus,
  resendVerification,
  login,
  banStatus,
  logout,
  forgotPassword,
  resetPassword,
  googleStart,
  googleCallback,
  me,
  session,
  changePassword,
  deleteAccount,
  startGuest,
  upgradeGuest,
  verifyGuestUpgrade,
  resendGuestUpgrade,
  guestStatus,
  guestGoogleStart,
  guestGoogleCallback
};
