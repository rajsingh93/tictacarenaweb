'use strict';

const { admin, one, many, rpc } = require('../utils/db');
const { ApiError } = require('../utils/ApiError');
const { achievementView, publicAchievementView, achievementDigest } = require('../utils/mappers');

let cachedAchievements = null;
let achievementsExpireAt = 0;
const ACHIEVEMENTS_CACHE_TTL = 10 * 60 * 1000;

function invalidateCache() {
  cachedAchievements = null;
  achievementsExpireAt = 0;
}

async function getCachedAchievements() {
  if (cachedAchievements && Date.now() < achievementsExpireAt) {
    return cachedAchievements;
  }
  const rows = await many(
    admin
      .from('achievements')
      .select('id, code, emoji, name, description, category, tier, metric, target, comparison, reward_coins, sort_order')
      .order('sort_order', { ascending: true }),
    'Could not load achievements'
  );
  cachedAchievements = rows;
  achievementsExpireAt = Date.now() + ACHIEVEMENTS_CACHE_TTL;
  return rows;
}

function metricValue(metrics, achievement) {
  const raw = Number(metrics?.[achievement.metric] ?? 0);
  if (achievement.comparison === 'lte') {

    return raw > 0 && raw <= achievement.target ? achievement.target : 0;
  }
  return Math.max(0, Math.min(raw, achievement.target));
}

function isUnlocked(metrics, achievement) {
  const raw = Number(metrics?.[achievement.metric] ?? 0);
  if (achievement.comparison === 'lte') return raw > 0 && raw <= achievement.target;
  return raw >= achievement.target;
}

function preview(items, limit) {
  // Same ordering the dashboard used to compute client-side: claimable rewards
  // first, then the milestones closest to completion.
  const claimable = items.filter((item) => item.unlocked && !item.claimed);
  const inProgress = items
    .filter((item) => !item.unlocked)
    .sort((a, b) => (b.percent || 0) - (a.percent || 0));
  const picks = [...claimable, ...inProgress].slice(0, limit);
  // Everything claimed: send one row so the dashboard can tell "all done"
  // apart from "no achievements at all".
  return picks.length ? picks : items.slice(0, 1);
}

/**
 * @param {object} user             owner of the progress being read
 * @param {object} [options]
 * @param {boolean} [options.publicView] another player is viewing: drop
 *        claim state and reward values, which are private account details
 * @param {number} [options.limit]  return only the first N milestones (dashboard)
 * @param {boolean} [options.compact] return the dashboard digest fields only
 */
async function list(user, { publicView = false, limit = 0, compact = false } = {}) {
  if (!(await require('./featureFlag.service').enabled('achievements'))) {
    return publicView
      ? { achievements: [], unlocked: 0, disabled: true }
      : { achievements: [], claimed: 0, unlocked: 0, disabled: true };
  }
  const [achievements, claimed, metrics] = await Promise.all([
    getCachedAchievements(),
    many(
      admin.from('user_achievements').select('achievement_id').eq('user_id', user.id),
      'Could not load your achievements'
    ),
    rpc('get_achievement_metrics', { p_user_id: user.id }, 'Could not calculate achievement progress')
  ]);

  const claimedIds = new Set(claimed.map((row) => String(row.achievement_id)));
  let items = achievements.map((achievement) => {
    const progress = metricValue(metrics, achievement);
    const unlocked = isUnlocked(metrics, achievement);
    return achievementView(achievement, {
      progress,
      percent: Math.round((progress / achievement.target) * 100),
      unlocked,
      claimed: claimedIds.has(String(achievement.id))
    });
  });

  const unlocked = items.filter((item) => item.unlocked).length;
  if (limit > 0) items = preview(items, limit);

  if (publicView) {
    return { achievements: items.map(publicAchievementView), unlocked };
  }
  if (compact) {
    return { achievements: items.map(achievementDigest), claimed: items.filter((item) => item.claimed).length, unlocked };
  }
  return {
    achievements: items,
    claimed: items.filter((item) => item.claimed).length,
    unlocked
  };
}

async function claim(user, achievementId) {
  if (!(await require('./featureFlag.service').enabled('achievements'))) {
    throw ApiError.forbidden('ACHIEVEMENTS_DISABLED', 'Achievements are temporarily disabled');
  }
  const id = Number(achievementId);
  if (!Number.isInteger(id) || id <= 0) {
    throw ApiError.badRequest('INVALID_ACHIEVEMENT', 'Invalid achievement');
  }

  const catalog = await getCachedAchievements();
  const achievement = catalog.find((a) => a.id === id);

  const [metrics, existing] = await Promise.all([
    rpc('get_achievement_metrics', { p_user_id: user.id }, 'Could not verify achievement progress'),
    one(
      admin
        .from('user_achievements')
        .select('achievement_id')
        .eq('user_id', user.id)
        .eq('achievement_id', id)
        .maybeSingle(),
      'Could not check your achievements'
    )
  ]);

  if (!achievement) throw ApiError.notFound('ACHIEVEMENT_NOT_FOUND', 'Achievement not found');
  if (existing) throw ApiError.conflict('ALREADY_CLAIMED', 'You have already claimed this achievement');
  if (!isUnlocked(metrics, achievement)) {
    throw ApiError.badRequest('NOT_UNLOCKED', 'Keep playing to unlock this achievement');
  }

  const result = await rpc(
    'claim_achievement',
    { p_user_id: user.id, p_achievement_id: id },
    'Could not claim the achievement'
  );

  const refreshed = await one(
    admin.from('users').select('coins').eq('id', user.id).single(),
    'Could not refresh your account'
  );

  return {
    message: result?.message || 'Achievement claimed',
    coins: result?.coins ?? refreshed.coins,
    reward: result?.reward ?? achievement.reward_coins,
    achievement_id: id
  };
}

module.exports = { list, claim, invalidateCache };
