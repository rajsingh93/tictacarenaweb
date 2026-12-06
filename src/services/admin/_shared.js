'use strict';

const { admin, one, many, rpc, count } = require('../../utils/db');
const { ApiError } = require('../../utils/ApiError');
const { cleanText, cleanMultiline } = require('../../utils/sanitize');
const { rankTitleForScore } = require('../../utils/rank');
const {
  MAX_PAGE,
  toId,
  listParams,
  searchTerm,
  dateRange,
  pageResult,
  notify
} = require('../../utils/adminQuery');
const adminOverview = require('../adminOverview.service');
const adminService = require('../admin.service');
const adminSecurity = require('../adminSecurity.service');
const audit = require('../audit.service');
const notificationService = require('../notification.service');
const leaderboardService = require('../leaderboard.service');
const { invalidateUserCache } = require('../../middleware/auth');

const USER_FILTERS = new Set(['all', 'online', 'banned', 'suspended', 'admins', 'verified', 'unverified', 'inactive']);
const MATCH_FILTERS = new Set(['all', 'settled', 'voided', 'disputed']);
const MATCH_MODES = new Set(['ranked', 'friendly', 'training']);
const TOURNAMENT_STATUSES = new Set(['draft', 'open', 'live', 'completed', 'cancelled']);
const TOURNAMENT_FORMATS = new Set(['single_elimination', 'round_robin', 'swiss']);
const SORTS = {
  newest: ['created_at', false],
  oldest: ['created_at', true],
  coins: ['coins', false],
  level: ['level', false],
  score: ['score', false],
  wins: ['wins', false],
  seen: ['last_seen', false],
  username: ['username', true]
};

const USER_LIST_COLUMNS =
  'id, username, email, avatar_url, avatar_emoji, level, xp, coins, wins, losses, draws, score, rank_title, is_admin, is_banned, banned_until, ban_reason, is_online, is_verified, is_bot, created_at, last_seen';

const TOURNAMENT_COLUMNS =
  'id, name, description, rules, format, mode, prize_pool, entry_fee, max_players, status, starts_at, created_at, completed_at, cancelled_reason, reward_structure, bracket, created_by';

const MATCH_COLUMNS =
  'id, game_key, mode, result, status, duration_seconds, created_at, void_reason, voided_at, ' +
  'player1:users!matches_player1_id_fkey(id, username, avatar_emoji, avatar_url, level, score, rank_title), ' +
  'player2:users!matches_player2_id_fkey(id, username, avatar_emoji, avatar_url, level, score, rank_title)';

// Rows come back from select('*') in some admin queries; never hand a secret to
// the console.
const PRIVATE_USER_FIELDS = new Set([
  'password',
  'password_hash',
  'twofa_secret',
  'totp_secret',
  'verification_token',
  'reset_token',
  'refresh_token',
  'access_token'
]);

function safeUser(row) {
  if (!row) return null;
  const out = {};
  for (const [key, value] of Object.entries(row)) {
    if (!PRIVATE_USER_FIELDS.has(key)) out[key] = value;
  }
  if ('rank_title' in out || out.score !== undefined) {
    out.rank_title = rankTitleForScore(out.score, out.rank_title);
  }
  return out;
}

// Live game state lives in the socket layer. Admin pages must not crash when it
// is unavailable, so every failure degrades to "no live games".
function safeLiveGames() {
  try {
    const game = require('../../socket/game');
    return game.liveGames().map((entry) => ({
      id: entry.id,
      mode: entry.mode,
      startedAt: entry.startedAt,
      turn: entry.currentTurn,
      durationSeconds: entry.durationSeconds,
      board: entry.board,
      players: [entry.players?.X, entry.players?.O].filter(Boolean)
    }));
  } catch (_) {
    return [];
  }
}

module.exports = {
  admin,
  one,
  many,
  rpc,
  count,
  ApiError,
  cleanText,
  cleanMultiline,
  adminOverview,
  adminService,
  adminSecurity,
  audit,
  notificationService,
  leaderboardService,
  invalidateUserCache,
  MAX_PAGE,
  USER_FILTERS,
  MATCH_FILTERS,
  MATCH_MODES,
  TOURNAMENT_STATUSES,
  TOURNAMENT_FORMATS,
  SORTS,
  USER_LIST_COLUMNS,
  MATCH_COLUMNS,
  TOURNAMENT_COLUMNS,
  toId,
  listParams,
  searchTerm,
  dateRange,
  pageResult,
  safeUser,
  safeLiveGames,
  notify
};
