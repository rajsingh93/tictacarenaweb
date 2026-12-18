'use strict';

const { rankTitleForScore, rankDetailsForScore } = require('./rank');

const SESSION_USER_COLUMNS =
  'id, username, email, avatar_url, avatar_emoji, bio, level, xp, xp_to_next, coins, wins, losses, draws, score, rank_title, is_admin, is_verified, email_verified, is_online, last_seen, last_login_date, login_streak, created_at, is_anonymous, guest_upgrade_email, guest_upgrade_username';
// XP progress is private: public profiles only expose the level reached. The
// own account still gets xp/xp_to_next from SESSION_USER_COLUMNS.
const PUBLIC_USER_COLUMNS =
  'id, username, avatar_url, avatar_emoji, bio, level, wins, losses, draws, score, rank_title, is_admin, is_verified, is_online, last_seen, created_at, is_banned, ban_reason, banned_until, last_admin_action_at';
const FRIEND_COLUMNS = 'id, username, avatar_url, avatar_emoji, level, score, rank_title, is_online, last_seen, last_login_date';
const SEARCH_COLUMNS = 'id, username, avatar_url, avatar_emoji, level, score, rank_title';
const CHAT_FRIEND_COLUMNS = 'id, username, avatar_url, avatar_emoji, is_online, last_seen';

const ADMIN_USER_COLUMNS =
  'id, username, email, avatar_url, avatar_emoji, bio, level, xp, xp_to_next, coins, wins, losses, draws, score, rank_title, is_admin, is_banned, banned_until, ban_reason, is_online, is_verified, verification_note, last_seen, created_at';

const SETTINGS_FIELDS = [
  'sound',
  'music',
  'haptics',
  'auto_rematch',
  'profile_visibility',
  'who_can_message',
  'block_invites',
  'push_notifications',
  'match_invites',
  'rewards',
  'friend_activity',
  'language'
];

function sessionUser(user) {
  if (!user) return null;
  const anonymous = Boolean(user.is_anonymous);
  const verifiedEmail = !anonymous && Boolean(user.email_verified);
  const rawEmail = String(user.email || '').trim();
  const safeEmail =
    anonymous || /@guest\.tictacarena\.invalid$/i.test(rawEmail) ? null : rawEmail || null;
  const adminFlag = verifiedEmail && Boolean(user.is_admin);
  return {
    id: user.id,
    username: user.username,
    email: safeEmail,
    avatar_url: user.avatar_url,
    avatar_emoji: user.avatar_emoji,
    bio: user.bio,
    level: user.level,
    xp: user.xp,
    xp_to_next: user.xp_to_next,
    coins: user.coins,
    wins: user.wins,
    losses: user.losses,
    draws: user.draws,
    score: Number(user.score) || 0,
    rank_title: rankTitleForScore(user.score, user.rank_title),
    rank: rankDetailsForScore(user.score, user.rank_title),
    global_rank: user.global_rank ?? null,
    is_admin: adminFlag,
    is_verified: !anonymous && verifiedEmail && Boolean(user.is_verified),
    email_verified: verifiedEmail,
    is_anonymous: anonymous,
    guest: anonymous,
    role: user.role || (anonymous ? 'guest' : adminFlag ? 'admin' : 'player'),
    account_type: user.account_type || (anonymous ? 'guest' : adminFlag ? 'admin' : 'verified'),
    ...(user.permissions ? { permissions: user.permissions } : {}),
    guest_upgrade_email: user.guest_upgrade_email || null,
    guest_upgrade_username: user.guest_upgrade_username || null,
    is_online: Boolean(user.is_online),
    last_seen: user.last_seen,
    last_login_date: user.last_login_date,
    login_streak: Number(user.login_streak) || 0,
    created_at: user.created_at
  };
}

// Minimal identity used by the public shell/session probe. It carries only
// what the navigation, guest banner and rank widgets render, never email,
// bio, match stats, login metadata or permissions.
function minimalSessionUser(user) {
  if (!user) return null;
  const anonymous = Boolean(user.is_anonymous);
  const verifiedEmail = !anonymous && Boolean(user.email_verified);
  const adminFlag = verifiedEmail && Boolean(user.is_admin);
  return {
    id: user.id,
    username: user.username,
    avatar_url: user.avatar_url,
    avatar_emoji: user.avatar_emoji,
    level: user.level,
    xp: user.xp,
    xp_to_next: user.xp_to_next,
    coins: user.coins,
    score: Number(user.score) || 0,
    rank_title: rankTitleForScore(user.score, user.rank_title),
    rank: rankDetailsForScore(user.score, user.rank_title),
    is_admin: adminFlag,
    is_anonymous: anonymous,
    guest: anonymous,
    ...(anonymous ? {
      guest_upgrade_email: user.guest_upgrade_email || null,
      guest_upgrade_username: user.guest_upgrade_username || null
    } : {})
  };
}

// Dashboard payload subset: the page renders profile stats, rank progress,
// unread dots and vault totals; everything else is fetched by its own page.
function dashboardUser(user) {
  if (!user) return null;
  const anonymous = Boolean(user.is_anonymous);
  const verifiedEmail = !anonymous && Boolean(user.email_verified);
  const adminFlag = verifiedEmail && Boolean(user.is_admin);
  return {
    id: user.id,
    username: user.username,
    avatar_url: user.avatar_url,
    avatar_emoji: user.avatar_emoji,
    level: user.level,
    xp: user.xp,
    xp_to_next: user.xp_to_next,
    coins: user.coins,
    wins: user.wins,
    losses: user.losses,
    draws: user.draws,
    score: Number(user.score) || 0,
    rank_title: rankTitleForScore(user.score, user.rank_title),
    rank: rankDetailsForScore(user.score, user.rank_title),
    global_rank: user.global_rank ?? null,
    is_admin: adminFlag,
    is_anonymous: anonymous,
    guest: anonymous,
    friend_count: Number(user.friend_count || 0),
    unread_notifications: Number(user.unread_notifications || 0),
    unread_messages: Number(user.unread_messages || 0),
    unclaimed_rewards: Number(user.unclaimed_rewards || 0)
  };
}

function publicPlayer(user, { includeCoins = false } = {}) {
  if (!user) return null;
  const player = {
    id: user.id,
    username: user.username,
    avatar_url: user.avatar_url,
    avatar_emoji: user.avatar_emoji,
    bio: user.bio,
    level: user.level,
    wins: user.wins,
    losses: user.losses,
    draws: user.draws,
    score: Number(user.score) || 0,
    rank_title: rankTitleForScore(user.score, user.rank_title),
    rank: rankDetailsForScore(user.score, user.rank_title),
    global_rank: user.global_rank ?? null,
    is_admin: Boolean(user.is_admin),
    is_verified: Boolean(user.is_verified),
    is_online: Boolean(user.is_online),
    last_seen: user.last_seen,
    created_at: user.created_at
  };
  if (includeCoins) player.coins = user.coins;
  return player;
}

function friendCard(user) {
  if (!user) return null;
  return {
    id: user.id,
    username: user.username,
    avatar_url: user.avatar_url,
    avatar_emoji: user.avatar_emoji,
    level: user.level,
    score: Number(user.score) || 0,
    rank: compactRank(user.score, user.rank_title),
    is_online: Boolean(user.is_online),
    last_seen: user.last_seen,
    last_login_date: user.last_login_date
  };
}

function searchCard(user) {
  if (!user) return null;
  return {
    id: user.id,
    username: user.username,
    avatar_url: user.avatar_url,
    avatar_emoji: user.avatar_emoji,
    level: user.level,
    score: Number(user.score) || 0,
    rank: compactRank(user.score, user.rank_title)
  };
}

function chatFriend(user) {
  if (!user) return null;
  return {
    id: user.id,
    username: user.username,
    avatar_url: user.avatar_url,
    avatar_emoji: user.avatar_emoji,
    is_online: Boolean(user.is_online),
    last_seen: user.last_seen || null
  };
}

// Ladder cards render only the crest and division label, so the progress
// counters of the full rank object are not needed for every row.
function compactRank(score, fallback) {
  const info = rankDetailsForScore(score, fallback);
  return {
    tier: info.tier,
    title: info.title,
    division: info.division,
    displayName: info.displayName
  };
}

function ladderEntry(player) {
  const ratingScore = Number(player.rating_score ?? player.score) || 0;
  return {
    globalRank: player.globalRank ?? player.rank ?? null,
    id: player.id,
    username: player.username,
    avatar_url: player.avatar_url,
    avatar_emoji: player.avatar_emoji,
    level: player.level,
    rank: compactRank(ratingScore, player.rank_title),
    wins: player.wins,
    losses: player.losses,
    draws: player.draws,
    score: Number(player.score) || 0
  };
}

function ladderSelf(user) {
  if (!user) return null;
  const ratingScore = Number(user.rating_score ?? user.score) || 0;
  return {
    id: user.id,
    username: user.username,
    avatar_url: user.avatar_url,
    avatar_emoji: user.avatar_emoji,
    level: Number(user.level) || 1,
    rank: compactRank(ratingScore, user.rank_title),
    wins: Number(user.wins) || 0,
    losses: Number(user.losses) || 0,
    draws: Number(user.draws) || 0,
    score: Number(user.score) || 0,
    rating_score: ratingScore,
    period_score: user.period_score !== undefined ? Number(user.period_score) || 0 : null
  };
}

function matchSummary(match, viewerId, { slim = false } = {}) {
  const isP1 = String(match.player1_id) === String(viewerId);
  const opponent = isP1 ? match.player2 : match.player1;
  const myResult =
    match.result === 'draw' ? 'draw' : String(match.winner_id) === String(viewerId) ? 'win' : 'loss';
  const view = {
    id: match.id,
    mode: match.mode,
    my_result: myResult,
    opponent_name: opponent?.username || 'Unknown'
  };
  if (!slim) {
    view.opponent_avatar = opponent?.avatar_emoji || '👤';
    view.opponent_avatar_url = opponent?.avatar_url || null;
  }
  view.xp_earned = isP1 ? match.xp_p1 : match.xp_p2;
  view.coins_earned = isP1 ? match.coins_p1 : match.coins_p2;
  view.duration_seconds = match.duration_seconds || 0;
  view.created_at = match.created_at;
  return view;
}

function matchDetail(match, viewerId) {
  return { ...matchSummary(match, viewerId), board_state: match.board_state };
}

function equippedItem(row) {
  const avatar = row.avatars || row.avatar || {};
  return {
    id: avatar.id,
    name: avatar.name,
    type: avatar.type,
    image_url: avatar.image_url,
    emoji: avatar.emoji,
    rarity: avatar.rarity,
    equipped: Boolean(row.equipped)
  };
}

function shopItem(item, purchase) {
  return {
    id: item.id,
    name: item.name,
    type: item.type,
    price: item.price,
    image_url: item.image_url,
    emoji: item.emoji,
    rarity: item.rarity,
    owned: Boolean(purchase),
    equipped: Boolean(purchase?.equipped)
  };
}

function notificationView(row, { includeActionData = true } = {}) {
  const view = {
    id: row.id,
    type: row.type,
    title: row.title,
    description: row.description,
    reward_coins: row.reward_coins || 0,
    reward_claimed: Boolean(row.reward_claimed),
    unread: !row.is_read,
    created_at: row.created_at
  };
  // Only the mailbox renders sender/subject details; other inboxes ask for the
  // slim shape so the JSON is not built and shipped for nothing.
  if (includeActionData) view.action_data = row.action_data || null;
  return view;
}

function achievementView(achievement, { progress, percent, unlocked, claimed }) {
  return {
    id: achievement.id,
    emoji: achievement.emoji,
    name: achievement.name,
    description: achievement.description,
    category: achievement.category,
    tier: achievement.tier,
    target: achievement.target,
    reward_coins: achievement.reward_coins,
    progress,
    percent,
    unlocked,
    claimed
  };
}

/**
 * Another player's achievements are informational only: the reward value and
 * whether they have claimed it are private account details.
 */
function publicAchievementView(item) {
  return {
    name: item.name,
    description: item.description,
    tier: item.tier,
    target: item.target,
    progress: item.progress,
    percent: item.percent,
    unlocked: item.unlocked
  };
}

/** The dashboard only previews a couple of milestones, so it gets a digest. */
function achievementDigest(item) {
  return {
    name: item.name,
    description: item.description,
    progress: item.progress,
    target: item.target,
    percent: item.percent,
    unlocked: item.unlocked,
    claimed: item.claimed
  };
}

function chatListEntry(chat) {
  return {
    id: chat.id,
    username: chat.username,
    avatar_url: chat.avatar_url,
    avatar_emoji: chat.avatar_emoji,
    is_online: Boolean(chat.is_online),
    last_seen: chat.show_presence === false ? null : chat.last_seen || null,
    show_presence: chat.show_presence !== false,
    last_message: chat.last_message,
    last_message_time: chat.last_message_time,
    unread_count: Number(chat.unread_count) || 0,
    archived: Boolean(chat.archived),
    pinned: Boolean(chat.pinned),
    muted: Boolean(chat.muted)
  };
}

/** The dispute list only labels the disputed match; scoring data stays out. */
function disputedMatch(match, viewerId) {
  const summary = matchSummary(match, viewerId, { slim: true });
  return {
    id: summary.id,
    mode: summary.mode,
    my_result: summary.my_result,
    opponent_name: summary.opponent_name,
    created_at: summary.created_at
  };
}

function settingsView(row) {
  if (!row) return null;
  const settings = {};
  SETTINGS_FIELDS.forEach((field) => {
    settings[field] = row[field];
  });
  return settings;
}

function adminUserCard(user) {
  return {
    id: user.id,
    username: user.username,
    email: user.email,
    avatar_url: user.avatar_url,
    avatar_emoji: user.avatar_emoji,
    level: user.level,
    rank_title: rankTitleForScore(user.score, user.rank_title),
    wins: user.wins,
    losses: user.losses,
    draws: user.draws,
    coins: user.coins,
    is_admin: Boolean(user.is_admin),
    is_banned: Boolean(user.is_banned),
    is_online: Boolean(user.is_online),
    created_at: user.created_at
  };
}

function adminUserDetail(user) {
  return {
    ...adminUserCard(user),
    xp: user.xp,
    xp_to_next: user.xp_to_next,
    score: user.score,
    bio: user.bio,
    is_verified: Boolean(user.is_verified),
    verification_note: user.verification_note,
    banned_until: user.banned_until,
    ban_reason: user.ban_reason,
    last_seen: user.last_seen
  };
}

module.exports = {
  minimalSessionUser,
  dashboardUser,
  compactRank,
  SESSION_USER_COLUMNS,
  PUBLIC_USER_COLUMNS,
  FRIEND_COLUMNS,
  SEARCH_COLUMNS,
  CHAT_FRIEND_COLUMNS,
  ADMIN_USER_COLUMNS,
  sessionUser,
  publicPlayer,
  friendCard,
  searchCard,
  chatFriend,
  ladderEntry,
  ladderSelf,
  matchSummary,
  matchDetail,
  equippedItem,
  shopItem,
  notificationView,
  achievementView,
  publicAchievementView,
  achievementDigest,
  chatListEntry,
  disputedMatch,
  settingsView,
  adminUserCard,
  adminUserDetail
};
