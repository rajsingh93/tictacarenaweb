'use strict';

const leaderboardService = require('../services/leaderboard.service');
const achievementService = require('../services/achievement.service');
const userService = require('../services/user.service');
const { invalidateUserCache } = require('../middleware/auth');

async function leaderboard(req, res) {
  if (!req.user && req.query.type !== 'friends') {
    res.set('Cache-Control', 'public, max-age=15, s-maxage=30, stale-while-revalidate=60');
    res.set('Vary', 'Origin, Accept-Encoding');
  }
  res.json(await leaderboardService.get(req.user, req.query.type));
}

async function achievements(req, res) {
  res.json(await achievementService.list(req.user));
}

async function claimAchievement(req, res) {
  const result = await achievementService.claim(req.user, req.params.id);
  invalidateUserCache(req.user.id);
  res.json(result);
}

async function settings(req, res) {
  res.json(await userService.getSettings(req.user.id));
}

async function updateSettings(req, res) {
  res.json(await userService.updateSettings(req.user.id, req.body));
}

module.exports = { leaderboard, achievements, claimAchievement, settings, updateSettings };
