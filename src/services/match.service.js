'use strict';

const { admin, one, many, rpc } = require('../utils/db');
const { ApiError } = require('../utils/ApiError');
const { minimalSessionUser, matchSummary, matchDetail } = require('../utils/mappers');
const settingsService = require('./settings.service');
const leaderboardService = require('./leaderboard.service');
const statsService = require('./stats.service');
const { invalidateUserCache } = require('../middleware/auth');

const BOT_USERNAME = 'TicBot';

const TRAINING_DAILY_REWARD_LIMIT = 30;
const MATCH_COLUMNS =
  'id, mode, result, winner_id, player1_id, player2_id, duration_seconds, xp_p1, xp_p2, coins_p1, coins_p2, created_at';

const MATCH_DETAIL_COLUMNS = `${MATCH_COLUMNS}, board_state`;
const MATCH_PLAYER_JOIN =
  'player1:users!matches_player1_id_fkey(id, username, avatar_url, avatar_emoji), player2:users!matches_player2_id_fkey(id, username, avatar_url, avatar_emoji)';

const HISTORY_LIMIT = 10;
// The history page shows the default ten; the post-game rail asks for twelve.
// Clamping to the default silently truncated that request, so allow a small
// bounded maximum instead of changing what the history page receives.
const HISTORY_MAX = 20;

async function history(user, { limit = HISTORY_LIMIT, offset = 0, slim = false } = {}) {
  const size = Math.min(Math.max(Number(limit) || HISTORY_LIMIT, 1), HISTORY_MAX);
  const start = Math.max(Number(offset) || 0, 0);
  const compact = slim === true || slim === '1' || slim === 'true';
  const playerJoin = compact
    ? 'player1:users!matches_player1_id_fkey(username), player2:users!matches_player2_id_fkey(username)'
    : MATCH_PLAYER_JOIN;
  const rows = await many(
    admin
      .from('match_history')
      .select(`match:matches!match_history_match_id_fkey(${MATCH_COLUMNS}, ${playerJoin})`)
      .eq('user_id', user.id)
      .order('created_at', { ascending: false })
      .order('id', { ascending: false })
      .range(start, start + size),
    'Could not load your match history'
  );
  const page = rows.slice(0, size);

  return {
    matches: page
      .map((row) => row.match)
      .filter(Boolean)
      .map((row) => matchSummary(row, user.id, { slim: compact })),
    hasMore: rows.length > size,
    limit: size,
    offset: start
  };
}

async function getMatch(user, matchId) {
  const id = Number(matchId);
  if (!Number.isInteger(id) || id <= 0) throw ApiError.badRequest('INVALID_MATCH', 'Invalid match id');

  const row = await one(
    admin
      .from('matches')
      .select(`${MATCH_DETAIL_COLUMNS}, ${MATCH_PLAYER_JOIN}`)
      .eq('id', id)
      .maybeSingle(),
    'Could not load the match'
  );

  if (!row) throw ApiError.notFound('MATCH_NOT_FOUND', 'Match not found');
  if (String(row.player1_id) !== String(user.id) && String(row.player2_id) !== String(user.id)) {
    throw ApiError.forbidden('MATCH_FORBIDDEN', 'You were not part of this match');
  }
  return { match: matchDetail(row, user.id) };
}

const WIN_LINES = [
  [0, 1, 2],
  [3, 4, 5],
  [6, 7, 8],
  [0, 3, 6],
  [1, 4, 7],
  [2, 5, 8],
  [0, 4, 8],
  [2, 4, 6]
];

function hasWinningLine(cells, mark) {
  return WIN_LINES.some(([a, b, c]) => cells[a] === mark && cells[b] === mark && cells[c] === mark);
}

function validateBoard(boardState, claimedResult) {
  const cells = String(boardState).split('');
  if (cells.length !== 9 || cells.some((cell) => !['X', 'O', '-'].includes(cell))) {
    throw ApiError.badRequest('INVALID_BOARD', 'That board state is not a valid game');
  }
  const x = cells.filter((cell) => cell === 'X').length;
  const o = cells.filter((cell) => cell === 'O').length;
  if (x !== o && x !== o + 1) {
    throw ApiError.badRequest('INVALID_BOARD', 'That board state is not a valid game');
  }
  const winnerX = hasWinningLine(cells, 'X');
  const winnerO = hasWinningLine(cells, 'O');
  if (winnerX && winnerO) {
    throw ApiError.badRequest('INVALID_BOARD', 'That board state is not a valid game');
  }
  if (winnerX && x !== o + 1) {
    throw ApiError.badRequest('INVALID_BOARD', 'That board state is not a valid game');
  }
  if (winnerO && o !== x) {
    throw ApiError.badRequest('INVALID_BOARD', 'That board state is not a valid game');
  }
  const winner = winnerX ? 'X' : winnerO ? 'O' : null;
  if (claimedResult === 'win' && winner !== 'X') {
    throw ApiError.badRequest('INVALID_BOARD', 'That board does not show a win');
  }
  if (claimedResult === 'loss' && winner !== 'O') {
    throw ApiError.badRequest('INVALID_BOARD', 'That board does not show a loss');
  }
  if (claimedResult === 'draw' && (winner || cells.includes('-'))) {
    throw ApiError.badRequest('INVALID_BOARD', 'That board is not a completed draw');
  }
}

let botUserCache = null;
let botUserCacheAt = 0;
const BOT_CACHE_TTL_MS = 10 * 60 * 1000;

async function botUser() {
  if (botUserCache && Date.now() - botUserCacheAt < BOT_CACHE_TTL_MS) {
    return botUserCache;
  }
  const existing = await one(
    admin.from('users').select('id, username').eq('username', BOT_USERNAME).maybeSingle(),
    'Could not load the training bot'
  );
  if (existing) {
    botUserCache = existing;
    botUserCacheAt = Date.now();
    return existing;
  }
  throw new ApiError(503, 'TRAINING_UNAVAILABLE', 'Training mode is not available right now');
}

async function trainingResult(user, input) {
  validateBoard(input.boardState, input.result);

  const startOfDay = new Date();
  startOfDay.setUTCHours(0, 0, 0, 0);
  const todayTraining = await many(
    admin
      .from('matches')
      .select('id, created_at')
      .eq('player1_id', user.id)
      .eq('mode', 'training')
      .gte('created_at', startOfDay.toISOString())
      .order('created_at', { ascending: false })
      .limit(TRAINING_DAILY_REWARD_LIMIT + 1),
    'Could not check your recent training games'
  );
  const recent = todayTraining[0];
  if (recent && Date.now() - new Date(recent.created_at).getTime() < 5000) {
    throw ApiError.tooMany('TRAINING_COOLDOWN', 'Please wait a moment before starting another training game');
  }

  const bot = await botUser();
  const rewardCapped = todayTraining.length >= TRAINING_DAILY_REWARD_LIMIT;

  // The result is client-reported, so only pay out for a board that could have
  // been played: any decided board needs at least five marks, and no real game
  // ends in under three seconds.
  const marks = (input.boardState.match(/[XO]/g) || []).length;
  const duration = Math.max(0, Number(input.durationSeconds) || 0);
  const plausibleGame = marks >= 5 && duration >= 3;

  const rewards = rewardCapped || !plausibleGame
    ? { xp: 0, coins: 0, score: 0 }
    : await settingsService.rewards('training', input.result);
  if (!rewards) throw ApiError.badRequest('INVALID_RESULT', 'Invalid training result');

  const result = input.result === 'win' ? 'player1' : input.result === 'loss' ? 'player2' : 'draw';
  const winnerId = input.result === 'win' ? user.id : input.result === 'loss' ? bot.id : null;
  const gameKey = `training:${user.id}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;

  await rpc(
    'settle_match',
    {
      p_game_key: gameKey,
      p_player1_id: user.id,
      p_player2_id: bot.id,
      p_winner_id: winnerId,
      p_mode: 'training',
      p_result: result,
      p_board_state: input.boardState,
      p_duration_seconds: Math.max(0, Number(input.durationSeconds) || 0),
      p_xp_p1: rewards.xp,
      p_xp_p2: 0,
      p_coins_p1: rewards.coins,
      p_coins_p2: 0,
      p_score_p1: rewards.score,
      p_score_p2: 0,
      p_comeback_win: false
    },
    'Could not save your training result'
  );

  invalidateUserCache(user.id);
  leaderboardService.invalidateCache([user.id]);
  statsService.invalidateCache();

  const refreshed = await one(
    admin
      .from('users')
      .select('id, username, avatar_url, avatar_emoji, level, xp, xp_to_next, coins, score, rank_title, is_admin, is_verified, email_verified, is_anonymous, guest_upgrade_email, guest_upgrade_username')
      .eq('id', user.id)
      .single(),
    'Could not refresh your account'
  );

  return {
    message: rewardCapped
      ? 'Training result saved. Daily reward limit reached; practice games no longer pay until tomorrow.'
      : 'Training result saved',
    result: input.result,
    rewards: { xp: rewards.xp, coins: rewards.coins, score: rewards.score },
    capped: rewardCapped,
    user: minimalSessionUser(refreshed)
  };
}

async function stats(user) {

  const summary = await rpc(
    'get_player_match_stats',
    { p_user_id: user.id },
    'Could not calculate your stats'
  );

  return {
    stats: {
      total: Number(summary?.total || 0),
      wins: Number(summary?.wins || 0),
      losses: Number(summary?.losses || 0),
      draws: Number(summary?.draws || 0),
      ranked: Number(summary?.ranked || 0),
      longest_win_streak: Number(summary?.longest_win_streak || 0)
    }
  };
}

module.exports = { history, getMatch, trainingResult, stats, BOT_USERNAME };
