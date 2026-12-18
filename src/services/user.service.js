'use strict';

const { admin, one, many, rpc } = require('../utils/db');
const { ApiError } = require('../utils/ApiError');
const {
  SESSION_USER_COLUMNS,
  PUBLIC_USER_COLUMNS,
  SEARCH_COLUMNS,
  sessionUser,
  dashboardUser,
  publicPlayer,
  searchCard,
  equippedItem
} = require('../utils/mappers');
const achievementService = require('./achievement.service');
const bannerService = require('./banner.service');
const matchService = require('./match.service');
const leaderboardService = require('./leaderboard.service');
const statsService = require('./stats.service');
const friendService = require('./friend.service');
const shopService = require('./shop.service');
const { cleanText, cleanMultiline, escapeLike, usernameSearchTerm } = require('../utils/sanitize');
const banService = require('./ban.service');

const SETTINGS_COLUMNS =
  'sound, music, haptics, auto_rematch, profile_visibility, who_can_message, block_invites, push_notifications, match_invites, rewards, friend_activity, language';

// Mirrors the column defaults in the schema. A missing row is served from
// here, so reading settings never writes to the database.
const SETTINGS_DEFAULTS = Object.freeze({
  sound: true,
  music: false,
  haptics: true,
  auto_rematch: false,
  profile_visibility: 'Everyone',
  who_can_message: 'Friends Only',
  block_invites: true,
  push_notifications: true,
  match_invites: true,
  rewards: true,
  friend_activity: false,
  language: 'English'
});

const EQUIPPED_CACHE = new Map();
const EQUIPPED_CACHE_TTL = 30 * 1000;
const EQUIPPED_PROMISES = new Map();
const SETTINGS_CACHE = new Map();
const SETTINGS_CACHE_TTL = 30 * 1000;
const SETTINGS_PROMISES = new Map();
const VISIBILITY_CACHE = new Map();
const VISIBILITY_CACHE_TTL = 15 * 1000;
const VISIBILITY_DEFAULT = 'Everyone';

function invalidateEquippedCache(userId) {
  if (userId) {
    EQUIPPED_CACHE.delete(String(userId));
    EQUIPPED_PROMISES.delete(String(userId));
  }
}

function invalidateSettingsCache(userId) {
  if (userId) {
    SETTINGS_CACHE.delete(String(userId));
    SETTINGS_PROMISES.delete(String(userId));
    VISIBILITY_CACHE.delete(String(userId));
  }
}

/**
 * The public profile gate only needs one column. Reading the whole settings
 * row (and creating it on first view) is unnecessary work for every profile
 * view and every profile-scoped achievements request.
 */
async function profileVisibility(userId) {
  const key = String(userId);
  const cached = VISIBILITY_CACHE.get(key);
  if (cached && Date.now() - cached.at < VISIBILITY_CACHE_TTL) return cached.value;
  const row = await one(
    admin.from('user_settings').select('profile_visibility').eq('user_id', userId).maybeSingle(),
    'Could not load this profile'
  );
  const value = row?.profile_visibility || VISIBILITY_DEFAULT;
  if (VISIBILITY_CACHE.size >= 1000) {
    const oldest = VISIBILITY_CACHE.keys().next().value;
    if (oldest !== undefined) VISIBILITY_CACHE.delete(oldest);
  }
  VISIBILITY_CACHE.set(key, { at: Date.now(), value });
  return value;
}

async function equippedFor(userId) {
  const key = String(userId);
  const cached = EQUIPPED_CACHE.get(key);
  if (cached && Date.now() - cached.at < EQUIPPED_CACHE_TTL) {
    return cached.items;
  }
  if (EQUIPPED_PROMISES.has(key)) return EQUIPPED_PROMISES.get(key);
  const promise = (async () => {
    try {
      const rows = await many(
        admin
          .from('purchased_avatars')
          .select('equipped, avatars(id, name, type, image_url, emoji, rarity)')
          .eq('user_id', userId)
          .eq('equipped', true),
        'Could not load your equipped items'
      );
      const items = rows.map(equippedItem).filter((item) => item.id);
      if (EQUIPPED_CACHE.size >= 1000) {
        const oldest = EQUIPPED_CACHE.keys().next().value;
        if (oldest !== undefined) EQUIPPED_CACHE.delete(oldest);
      }
      EQUIPPED_CACHE.set(key, { at: Date.now(), items });
      return items;
    } finally {
      EQUIPPED_PROMISES.delete(key);
    }
  })();
  EQUIPPED_PROMISES.set(key, promise);
  return promise;
}

async function getSettings(userId) {
  const key = String(userId);
  const cached = SETTINGS_CACHE.get(key);
  if (cached && Date.now() - cached.at < SETTINGS_CACHE_TTL) {
    return cached.row;
  }
  if (SETTINGS_PROMISES.has(key)) return SETTINGS_PROMISES.get(key);
  const promise = (async () => {
    try {
      let row = await one(
        admin.from('user_settings').select(SETTINGS_COLUMNS).eq('user_id', userId).maybeSingle(),
        'Could not load your settings'
      );
      // Reads never create a row; a missing row means the schema defaults.
      // The write path still upserts, so the row appears on the first update.
      if (!row) row = { ...SETTINGS_DEFAULTS };
      if (SETTINGS_CACHE.size >= 1000) {
        const oldest = SETTINGS_CACHE.keys().next().value;
        if (oldest !== undefined) SETTINGS_CACHE.delete(oldest);
      }
      SETTINGS_CACHE.set(key, { at: Date.now(), row });
      return row;
    } finally {
      SETTINGS_PROMISES.delete(key);
    }
  })();
  SETTINGS_PROMISES.set(key, promise);
  return promise;
}

const SETTINGS_UPDATE_FIELDS = [
  'sound', 'music', 'haptics', 'auto_rematch', 'profile_visibility', 'who_can_message',
  'block_invites', 'push_notifications', 'match_invites', 'rewards', 'friend_activity', 'language'
];

async function updateSettings(userId, patch = {}) {
  const payload = { user_id: userId };
  for (const field of SETTINGS_UPDATE_FIELDS) {
    if (patch[field] !== undefined) payload[field] = patch[field];
  }
  if (Object.keys(payload).length === 1) return getSettings(userId);
  const row = await one(
    admin.from('user_settings').upsert(payload, { onConflict: 'user_id' }).select(SETTINGS_COLUMNS).single(),
    'Could not save your settings'
  );
  invalidateSettingsCache(userId);
  return row;
}

async function membership(userId, targetId) {
  if (!userId || !targetId) return null;
  if (String(userId) === String(targetId)) return 'self';
  const row = await one(
    admin
      .from('friends')
      .select('user_id, friend_id, status')
      .or(
        `and(user_id.eq.${userId},friend_id.eq.${targetId}),and(user_id.eq.${targetId},friend_id.eq.${userId})`
      )
      .maybeSingle(),
    'Could not check friendship'
  );
  if (!row) return null;
  if (row.status === 'blocked') return row.user_id === Number(userId) ? 'blocked' : 'blocked_by';
  if (row.status === 'pending') return row.user_id === Number(userId) ? 'request_sent' : 'request_received';
  return 'friends';
}

const BADGE_CACHE = new Map();
const BADGE_PROMISES = new Map();
const BADGE_VERSION = new Map();
const BADGE_CACHE_TTL = 2000;

function invalidateBadgeCache(userId) {
  const key = String(userId);
  BADGE_CACHE.delete(key);
  BADGE_PROMISES.delete(key);
  BADGE_VERSION.set(key, (BADGE_VERSION.get(key) || 0) + 1);
}

function invalidateAllBadgeCache() {
  const keys = new Set([...BADGE_CACHE.keys(), ...BADGE_PROMISES.keys()]);
  keys.forEach(invalidateBadgeCache);
}

/**
 * Dashboard boot fires `/users/me` and `/users/dashboard` together; both need
 * the unread counters. A very short cache (with in-flight de-duplication) lets
 * the two requests share one database round trip without showing stale counts.
 */
async function badgeCounts(userId) {
  const key = String(userId);
  const cached = BADGE_CACHE.get(key);
  if (cached && Date.now() - cached.at < BADGE_CACHE_TTL) return cached.value;
  if (BADGE_PROMISES.has(key)) return BADGE_PROMISES.get(key);
  const version = BADGE_VERSION.get(key) || 0;
  const promise = (async () => {
    try {
      const value = await rpc(
        'get_user_badge_counts',
        { p_user_id: userId },
        'Could not load your counters'
      );
      if ((BADGE_VERSION.get(key) || 0) === version) {
        if (BADGE_CACHE.size >= 1000) {
          const oldest = BADGE_CACHE.keys().next().value;
          if (oldest !== undefined) BADGE_CACHE.delete(oldest);
        }
        BADGE_CACHE.set(key, { at: Date.now(), value });
      }
      return value;
    } finally {
      if (BADGE_PROMISES.get(key) === promise) BADGE_PROMISES.delete(key);
    }
  })();
  BADGE_PROMISES.set(key, promise);
  return promise;
}

async function me(user) {

  const [equipped, badges, globalRank] = await Promise.all([
    equippedFor(user.id),
    badgeCounts(user.id),
    leaderboardService.userPosition(user.id)
  ]);

  return {
    user: {
      ...sessionUser({ ...user, global_rank: globalRank }),
      friend_count: Number(badges?.friends || 0),
      unread_notifications: Number(badges?.notifications || 0),
      unread_messages: Number(badges?.messages || 0),
      unclaimed_rewards: Number(badges?.rewards || 0)
    },
    equipped
  };
}

async function dashboard(user) {
  const [
    meData,
    bannersData,
    recentMatchData,
    achievementsData,
    topPlayersList,
    friendsData,
    ownedData
  ] = await Promise.all([
    me(user),
    bannerService.activeBanners().catch(() => ({ banners: [] })),
    matchService.history(user, { limit: 1 }).catch(() => ({ matches: [] })),
    // The page previews two milestones, so it gets the same two the client
    // would have picked, already trimmed to the fields it renders.
    achievementService.list(user, { compact: true, limit: 2 }).catch(() => ({ achievements: [] })),
    leaderboardService.topPlayers('global', 4).catch(() => []),
    // The dashboard previews at most four friends and only counts vault items,
    // so it asks for the small payload instead of the full lists.
    user.is_anonymous
      ? Promise.resolve({ friends: [] })
      : friendService.listFriends(user, { limit: 4 }).catch(() => ({ friends: [] })),
    user.is_anonymous
      ? Promise.resolve({ skins: 0, frames: 0 })
      : shopService.vaultSummary(user).catch(() => ({ skins: 0, frames: 0 }))
  ]);

  return {
    user: dashboardUser(meData.user),
    equipped: meData.equipped,
    // The dashboard carousel renders the copy only, not banner ids or theming.
    banners: (bannersData.banners || []).map(({ tag, title, sub }) => ({ tag, title, sub })),
    recentMatch: (recentMatchData.matches || [])[0] || null,
    achievements: achievementsData.achievements || [],
    leaderboard: topPlayersList || [],
    friends: friendsData.friends || [],
    vault: {
      skins: Number(ownedData.skins || 0),
      frames: Number(ownedData.frames || 0),
      rewards: meData.user.unclaimed_rewards || 0,
      coins: meData.user.coins || 0
    }
  };
}

async function assertProfileVisible(viewer, targetId) {
  const relation = viewer?.id ? (await membership(viewer.id, targetId)) || 'none' : 'none';
  if (relation === 'self' || relation === 'friends') return relation;

  const visibility = await profileVisibility(targetId);
  if (visibility === 'Private') {
    throw ApiError.forbidden('PROFILE_PRIVATE', 'This profile is private');
  }
  if (visibility === 'Friends Only') {
    throw ApiError.forbidden('PROFILE_FRIENDS_ONLY', 'Only friends can view this profile');
  }
  return relation;
}

/**
 * A banned account keeps a public page, but it is an account-status page, not
 * an interactive profile. Only the public ban facts and the identity needed to
 * recognise the account are returned; no equipment, achievements, friend state
 * or actions can be reached from it.
 */
function bannedProfileView(target) {
  const ban = banService.banInfo(target);
  if (!ban) return null;
  // A public profile never exposes moderation notes or the exact internal
  // timeline. Keep only the fact and type of suspension needed by the page.
  const publicBan = {
    reason: 'This account is suspended.',
    banned_until: ban.permanent ? null : ban.banned_until,
    banned_at: null,
    permanent: ban.permanent
  };
  return {
    banned: true,
    user: {
      id: target.id,
      username: target.username,
      avatar_url: target.avatar_url,
      avatar_emoji: target.avatar_emoji,
      level: target.level,
      created_at: target.created_at,
      is_banned: true,
      is_online: false
    },
    ban: publicBan,
    equipped: [],
    friendship_status: 'banned',
    is_self: false,
    restrictions: {
      friend_request: false,
      private_chat: false,
      challenge: false,
      view_achievements: false
    }
  };
}

async function profileFromRow(viewer, target, { includeAchievements = false, achievementsLimit = 0 } = {}) {
  const banned = bannedProfileView(await banService.clearExpiredBan(target));
  if (banned) return banned;

  const relation = await assertProfileVisible(viewer, target.id);
  const isSelf = relation === 'self';
  const [equipped, achievementsData, globalRank] = await Promise.all([
    equippedFor(target.id),
    includeAchievements
      ? achievementService
          .list({ id: Number(target.id) }, { publicView: true })
          .catch(() => ({ achievements: [], unlocked: 0 }))
      : Promise.resolve(null),
    leaderboardService.userPosition(target.id).catch(() => null)
  ]);

  const payload = {
    // Coins are only part of your own profile and come from the verified
    // session account, so the users table is never queried for them here.
    user: publicPlayer(
      isSelf ? { ...target, coins: viewer?.coins, global_rank: globalRank } : { ...target, global_rank: globalRank },
      { includeCoins: isSelf }
    ),
    equipped,
    friendship_status: relation,
    is_self: isSelf
  };

  if (achievementsData) {
    const allItems = achievementsData.achievements || [];
    payload.achievements = {
      items: achievementsLimit > 0 ? allItems.slice(0, achievementsLimit) : allItems,
      unlocked: Number(achievementsData.unlocked) || 0,
      total: allItems.length
    };
  }

  return payload;
}

async function profile(viewer, targetId, { includeAchievements = false, achievementsLimit = 0 } = {}) {
  const id = Number(targetId);
  if (!Number.isInteger(id) || id <= 0) throw ApiError.badRequest('INVALID_USER', 'Invalid player id');

  const target = await one(
    admin.from('users').select(PUBLIC_USER_COLUMNS).eq('id', id).maybeSingle(),
    'Could not load this profile'
  );
  if (!target) throw ApiError.notFound('USER_NOT_FOUND', 'Player not found');

  return profileFromRow(viewer, target, { includeAchievements, achievementsLimit });
}

async function profileByUsername(viewer, username, { includeAchievements = false, achievementsLimit = 0 } = {}) {
  const clean = cleanText(username, 30).trim();
  if (!clean) throw ApiError.badRequest('INVALID_USERNAME', 'Invalid username');
  const escaped = escapeLike(clean);

  const target = await one(
    admin.from('users').select(PUBLIC_USER_COLUMNS).ilike('username', escaped).maybeSingle(),
    'Could not look up player by username'
  );
  if (!target) throw ApiError.notFound('USER_NOT_FOUND', 'Player not found');

  return profileFromRow(viewer, target, { includeAchievements, achievementsLimit });
}

async function publicAchievements(viewer, targetId) {
  const id = Number(targetId);
  if (!Number.isInteger(id) || id <= 0) throw ApiError.badRequest('INVALID_USER', 'Invalid player id');

  // The profile response is not needed here; check existence and visibility
  // instead of rebuilding the whole profile (and its equipment query).
  const target = await one(
    admin.from('users').select('id, is_banned, ban_reason, banned_until, last_admin_action_at').eq('id', id).maybeSingle(),
    'Could not load this profile'
  );
  if (!target) throw ApiError.notFound('USER_NOT_FOUND', 'Player not found');
  if (banService.banInfo(target)) return { achievements: [], unlocked: 0, total: 0, banned: true };
  await assertProfileVisible(viewer, id);

  return achievementService.list({ id }, { publicView: true });
}

const USERNAME_RE = /^[a-zA-Z0-9_ ]{3,20}$/;

function normalizeUsernameInput(value) {
  return cleanText(value, 80).replace(/\s+/g, ' ').trim();
}

function usernameIssue(username) {
  if (username.length < 3) return 'Username must be at least 3 characters';
  if (username.length > 20) return 'Username must be 20 characters or fewer';
  if (!USERNAME_RE.test(username)) {
    return 'Username can only contain letters, numbers, spaces and underscores';
  }
  return '';
}

async function usernameTaken(username, { ignoreUserId = null } = {}) {
  const needle = username.toLowerCase();
  const escaped = username.replace(/[\\%_]/g, '\\$&');

  const users = await many(
    admin.from('users').select('id, username').ilike('username', escaped),
    'Could not check username availability'
  );
  if (
    users.some(
      (row) =>
        String(row.id) !== String(ignoreUserId) && String(row.username || '').toLowerCase() === needle
    )
  ) {
    return true;
  }

  const intents = await many(
    admin
      .from('signup_intents')
      .select('id, username')
      .ilike('username', escaped)
      .gte('expires_at', new Date().toISOString()),
    'Could not check username availability'
  );
  return intents.some((row) => String(row.username || '').toLowerCase() === needle);
}

async function usernameAvailability(user, value) {
  const username = normalizeUsernameInput(value);
  const issue = usernameIssue(username);
  if (issue) {
    throw ApiError.badRequest('INVALID_USERNAME', issue, [{ field: 'username', message: issue }]);
  }

  if (String(user.username || '').toLowerCase() === username.toLowerCase()) {
    return { username, available: true, current: true };
  }

  const taken = await usernameTaken(username, { ignoreUserId: user.id });
  return { username, available: !taken, current: false };
}

async function updateMe(user, input) {
  const patch = {};

  if (input.username !== undefined) {
    const username = normalizeUsernameInput(input.username);
    const issue = usernameIssue(username);
    if (issue) {
      throw ApiError.badRequest('INVALID_USERNAME', issue, [{ field: 'username', message: issue }]);
    }
    if (await usernameTaken(username, { ignoreUserId: user.id })) {
      throw ApiError.conflict('USERNAME_TAKEN', 'That username is already taken');
    }
    patch.username = username;
  }

  if (input.bio !== undefined) patch.bio = cleanMultiline(input.bio, 160);
  if (input.avatar_emoji !== undefined) {
    const emoji = cleanText(input.avatar_emoji, 8);
    if (!emoji) throw ApiError.badRequest('INVALID_AVATAR', 'Choose an avatar emoji');
    patch.avatar_emoji = emoji;
  }

  if (!Object.keys(patch).length) {
    throw ApiError.badRequest('NO_CHANGES', 'No profile changes were supplied');
  }

  const { data: updated, error } = await admin
    .from('users')
    .update(patch)
    .eq('id', user.id)
    .select(SESSION_USER_COLUMNS)
    .single();

  if (error) {

    if (error.code === '23505' || /duplicate key/i.test(String(error.message))) {
      throw ApiError.conflict('USERNAME_TAKEN', 'That username was just taken. Choose another one.');
    }
    throw new ApiError(502, 'DATABASE_ERROR', 'Could not update your profile');
  }

  if (
    patch.username &&
    String(patch.username).toLowerCase() !== String(user.username || '').toLowerCase()
  ) {
    leaderboardService.invalidateCache();
    statsService.invalidateCache();
  }

  const globalRank = await leaderboardService.userPosition(user.id).catch(() => null);
  return { user: sessionUser({ ...updated, global_rank: globalRank }), equipped: await equippedFor(user.id) };
}

async function search(user, query) {
  const needle = usernameSearchTerm(query, 40);
  if (needle.length < 2) {
    throw ApiError.badRequest('SEARCH_TOO_SHORT', 'Search for at least 2 characters');
  }
  const rows = await many(
    admin
      .from('users')
      .select(SEARCH_COLUMNS)
      .ilike('username', `%${needle}%`)
      .neq('id', user.id)
      .eq('is_bot', false)
      .eq('is_banned', false)
      .order('username', { ascending: true })
      .limit(20),
    'Search failed'
  );
  return { users: rows.map(searchCard) };
}

async function setAvatar(user, imageUrl) {
  const updated = await one(
    admin
      .from('users')
      .update({ avatar_url: imageUrl })
      .eq('id', user.id)
      .select(SESSION_USER_COLUMNS)
      .single(),
    'Could not update your avatar'
  );

  const current = await many(
    admin
      .from('purchased_avatars')
      .select('avatar_id, avatars(id, type)')
      .eq('user_id', user.id)
      .eq('equipped', true),
    'Could not load your equipped items'
  );

  if (Array.isArray(current)) {
    const avatarRow = current.find((row) => row.avatars && row.avatars.type === 'avatar');
    if (avatarRow?.avatar_id) {
      await admin
        .from('purchased_avatars')
        .update({ equipped: false })
        .eq('user_id', user.id)
        .eq('avatar_id', avatarRow.avatar_id);
    }
  }

  return { user: sessionUser(updated) };
}

async function setOnline(userId, online) {
  const patch = online
    ? { is_online: true, last_seen: new Date().toISOString() }
    : { is_online: false, last_seen: new Date().toISOString() };
  await admin.from('users').update(patch).eq('id', userId);
}

async function unreadSummary(userId) {
  const badges = await badgeCounts(userId);
  return {
    notifications: Number(badges?.notifications || 0),
    messages: Number(badges?.messages || 0)
  };
}

async function transactions(userId, limit = 30) {
  const rows = await many(
    admin
      .from('coin_transactions')
      .select('amount, type, description, created_at')
      .eq('user_id', userId)
      .order('created_at', { ascending: false })
      .limit(Math.min(Math.max(Number(limit) || 30, 1), 100)),
    'Could not load your coin history'
  );
  return { transactions: rows };
}

module.exports = {
  me,
  dashboard,
  profile,
  profileByUsername,
  publicAchievements,
  updateMe,
  usernameAvailability,
  search,
  setAvatar,
  equippedFor,
  invalidateEquippedCache,
  invalidateBadgeCache,
  invalidateAllBadgeCache,
  membership,
  getSettings,
  updateSettings,
  invalidateSettingsCache,
  setOnline,
  unreadSummary,
  transactions
};
