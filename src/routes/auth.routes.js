'use strict';

const express = require('express');
const asyncHandler = require('../utils/asyncHandler');
const auth = require('../controllers/auth.controller');
const { requireAuth, optionalAuth } = require('../middleware/auth');
const { validate } = require('../middleware/validate');
const {
  authLimiter,
  banStatusLimiter,
  verificationStatusLimiter,
  resendVerificationLimiter
} = require('../middleware/rateLimit');
const {
  signupSchema,
  loginSchema,
  guestUpgradeSchema,
  guestVerifySchema,
  verificationSchema,
  forgotPasswordSchema,
  resetPasswordSchema,
  changePasswordSchema,
  deleteAccountSchema
} = require('../validation/schemas');
const { requireFullAccount } = require('../middleware/auth');

const router = express.Router();

router.post('/signup', authLimiter, validate(signupSchema), asyncHandler(auth.signup));
router.post(
  '/verification-status',
  verificationStatusLimiter,
  validate(verificationSchema),
  asyncHandler(auth.verificationStatus)
);
router.post(
  '/resend-verification',
  authLimiter,
  resendVerificationLimiter,
  validate(verificationSchema),
  asyncHandler(auth.resendVerification)
);
router.post('/login', authLimiter, optionalAuth, validate(loginSchema), asyncHandler(auth.login));
// Banned accounts use this to read their own ban state without regaining access.
router.get('/ban-status', banStatusLimiter, asyncHandler(auth.banStatus));

// Guest (anonymous) accounts: start, upgrade, verify, resend and status.
router.post('/guest', authLimiter, optionalAuth, asyncHandler(auth.startGuest));
router.post('/guest/upgrade', authLimiter, requireAuth, validate(guestUpgradeSchema), asyncHandler(auth.upgradeGuest));
router.post(
  '/guest/verify',
  verificationStatusLimiter,
  optionalAuth,
  validate(guestVerifySchema),
  asyncHandler(auth.verifyGuestUpgrade)
);
router.post(
  '/guest/resend',
  authLimiter,
  resendVerificationLimiter,
  requireAuth,
  asyncHandler(auth.resendGuestUpgrade)
);
router.get('/guest/status', requireAuth, asyncHandler(auth.guestStatus));
router.get('/guest/google', authLimiter, requireAuth, asyncHandler(auth.guestGoogleStart));
router.get('/guest/google/callback', asyncHandler(auth.guestGoogleCallback));
router.post('/forgot-password', authLimiter, validate(forgotPasswordSchema), asyncHandler(auth.forgotPassword));
router.post('/reset-password', authLimiter, validate(resetPasswordSchema), asyncHandler(auth.resetPassword));

router.get('/google', authLimiter, optionalAuth, asyncHandler(auth.googleStart));
router.get('/google/callback', asyncHandler(auth.googleCallback));

router.post('/logout', optionalAuth, asyncHandler(auth.logout));
router.get('/session', optionalAuth, asyncHandler(auth.session));
router.get('/me', requireAuth, asyncHandler(auth.me));
router.post(
  '/change-password',
  requireAuth,
  requireFullAccount,
  authLimiter,
  validate(changePasswordSchema),
  asyncHandler(auth.changePassword)
);
router.delete(
  '/account',
  requireAuth,
  authLimiter,
  validate(deleteAccountSchema),
  asyncHandler(auth.deleteAccount)
);

module.exports = router;
