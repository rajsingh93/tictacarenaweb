'use strict';

const express = require('express');
const asyncHandler = require('../utils/asyncHandler');
const { leaderboard, achievements, claimAchievement, settings, updateSettings } = require('../controllers/profile.controller');
const { optionalAuth, requireAuth, requireFullAccount } = require('../middleware/auth');
const { validate } = require('../middleware/validate');
const { settingsSchema } = require('../validation/schemas');

const router = express.Router();

router.get('/leaderboard', optionalAuth, asyncHandler(leaderboard));
router.get('/achievements', requireAuth, asyncHandler(achievements));
// Reward claims are permanent-account features.
router.post('/achievements/:id/claim', requireAuth, requireFullAccount, asyncHandler(claimAchievement));
router.get('/settings', requireAuth, asyncHandler(settings));
router.put('/settings', requireAuth, validate(settingsSchema), asyncHandler(updateSettings));

module.exports = router;
