'use strict';

const userService = require('../services/user.service');
const uploadService = require('../services/upload.service');
const { invalidateUserCache } = require('../middleware/auth');
const { invalidateEquippedCache } = userService;
const { ApiError } = require('../utils/ApiError');
const realtime = require('../socket/realtime');

async function me(req, res) {
  res.json(await userService.me(req.user));
}

async function dashboard(req, res) {
  res.json(await userService.dashboard(req.user));
}

// The player page renders the public profile and its achievements together;
// `?include=achievements` lets it do that in one round trip.
function wantsAchievements(req) {
  return String(req.query.include || '')
    .split(',')
    .map((part) => part.trim())
    .includes('achievements');
}

function achievementsLimit(req) {
  const raw = Number(req.query.achievementsLimit);
  return Number.isInteger(raw) && raw > 0 ? Math.min(raw, 100) : 0;
}

async function profile(req, res) {
  res.json(
    await userService.profile(req.user, req.params.id, {
      includeAchievements: wantsAchievements(req),
      achievementsLimit: achievementsLimit(req)
    })
  );
}

async function profileByUsername(req, res) {
  res.json(
    await userService.profileByUsername(req.user, req.params.username, {
      includeAchievements: wantsAchievements(req),
      achievementsLimit: achievementsLimit(req)
    })
  );
}

async function achievements(req, res) {
  res.json(await userService.publicAchievements(req.user, req.params.id));
}

async function updateMe(req, res) {
  // Invalidate after the write: invalidating first lets a concurrent request
  // re-cache the old profile for the whole TTL.
  const result = await userService.updateMe(req.user, req.body);
  invalidateUserCache(req.user.id);
  invalidateEquippedCache(req.user.id);
  if (result?.user) realtime.toUser(req.user.id, 'user:update', { user: result.user });
  res.json(result);
}

async function usernameAvailable(req, res) {
  res.json(await userService.usernameAvailability(req.user, req.query.username));
}

async function search(req, res) {
  res.json(await userService.search(req.user, req.query.q || ''));
}

async function uploadAvatar(req, res) {
  if (!req.file) throw ApiError.badRequest('IMAGE_REQUIRED', 'Choose an image to upload');
  const uploaded = await uploadService.uploadImage(req.file, { folder: `tictacarena/users/${req.user.id}` });
  const result = await userService.setAvatar(req.user, uploaded.url);
  invalidateUserCache(req.user.id);
  invalidateEquippedCache(req.user.id);
  if (result?.user) realtime.toUser(req.user.id, 'user:update', { user: result.user });
  res.status(201).json(result);
}

async function unread(req, res) {
  res.json(await userService.unreadSummary(req.user.id));
}

async function transactions(req, res) {
  res.json(await userService.transactions(req.user.id, req.query.limit));
}

module.exports = {
  me,
  dashboard,
  profile,
  profileByUsername,
  achievements,
  updateMe,
  usernameAvailable,
  search,
  uploadAvatar,
  unread,
  transactions
};
