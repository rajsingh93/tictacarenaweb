'use strict';

const crypto = require('crypto');
const { admin, one, rpc } = require('../utils/db');
const presence = require('./presence');
const notificationService = require('../services/notification.service');
const chatService = require('../services/chat.service');
const friendService = require('../services/friend.service');
const userService = require('../services/user.service');
const leaderboardService = require('../services/leaderboard.service');
const statsService = require('../services/stats.service');
const settingsService = require('../services/settings.service');
const restrictionService = require('../services/restriction.service');
const banService = require('../services/ban.service');
const { createRateLimiter, limited } = require('./rateLimit');
const { invalidateUserCache } = require('../middleware/auth');
const { rankTitleForScore, rankDetailsForScore } = require('../utils/rank');
const { SESSION_USER_COLUMNS, sessionUser } = require('../utils/mappers');
const realtime = require('./realtime');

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

const PLAYER_FIELDS = 'id, username, avatar_url, avatar_emoji, level, score, rank_title, is_online';

const TURN_MS = 30_000;
const DISCONNECT_FORFEIT_MS = 10_000;
const QUEUE_MAX_MS = 5 * 60_000;
const INITIAL_HANDOFF_GRACE_MS = 20_000;
const FINISHED_RETENTION_MS = 2 * 60_000;
const ABANDONED_GAME_MS = 30 * 60_000;

let cachedTimings = {
  turnMs: TURN_MS,
  disconnectForfeitMs: DISCONNECT_FORFEIT_MS,
  queueMaxMs: QUEUE_MAX_MS
};
let timingsLoadedAt = 0;

async function refreshTimings() {
  if (Date.now() - timingsLoadedAt < 15_000) return cachedTimings;
  try {
    const cfg = await settingsService.game();
    cachedTimings = {
      turnMs: Math.min(Math.max(Number(cfg?.turnSeconds) || 30, 5), 300) * 1000,
      disconnectForfeitMs: Math.min(Math.max(Number(cfg?.disconnectForfeitSeconds) || 10, 3), 300) * 1000,
      queueMaxMs: Math.min(Math.max(Number(cfg?.matchmakingMaxSeconds) || 300, 10), 3600) * 1000
    };
    timingsLoadedAt = Date.now();
  } catch (_) {}
  return cachedTimings;
}

const games = new Map();

const matchmakingQueue = [];
const rooms = new Map();

const pendingInvites = new Map();
const INVITE_TTL_MS = 5 * 60_000;
const activeGameByUser = new Map();
const reservedUsers = new Set();

let io = null;

function generateId() {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const id = crypto.randomBytes(6).toString('hex');
    if (!games.has(id)) return id;
  }
  throw new Error('Could not allocate a game id');
}

function generateRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  for (let attempt = 0; attempt < 20; attempt += 1) {
    let code = '';
    for (let i = 0; i < 6; i += 1) {
      code += chars[Math.floor(Math.random() * chars.length)];
    }
    if (!rooms.has(code)) return code;
  }
  throw new Error('Could not allocate a room code');
}

function playerView(user) {
  return {
    id: user.id,
    username: user.username,
    avatar_url: user.avatar_url,
    avatar_emoji: user.avatar_emoji,
    level: user.level,
    score: Number(user.score) || 0,
    rank_title: rankTitleForScore(user.score, user.rank_title),
    rank: rankDetailsForScore(user.score, user.rank_title)
  };
}

async function loadPlayer(userId) {
  const row = await one(
    admin.from('users').select(PLAYER_FIELDS).eq('id', userId).maybeSingle(),
    'Could not load a player'
  );
  return row ? playerView(row) : null;
}

function winnerMark(board) {
  for (const [a, b, c] of WIN_LINES) {
    if (board[a] && board[a] === board[b] && board[a] === board[c]) return board[a];
  }
  return null;
}

function normalizedBoard(board) {
  return board.map((cell) => cell || '-').join('');
}

function activeGameForUser(userId) {
  const gameId = activeGameByUser.get(String(userId));
  if (!gameId) return null;
  const game = games.get(gameId);
  if (!game || game.finished) {
    activeGameByUser.delete(String(userId));
    return null;
  }
  return game;
}

function hasActiveGame(userId) {
  return Boolean(activeGameForUser(userId));
}

function inviteKey(roomCode, friendId) {
  return `${roomCode}:${String(friendId)}`;
}

function clearRoomInvites(roomCode) {
  for (const [key, invite] of pendingInvites) {
    if (invite.roomCode === roomCode) pendingInvites.delete(key);
  }
}

function socketIsLive(socketId) {
  return Boolean(socketId && io.sockets.sockets.get(socketId));
}

function reserveUser(userId) {
  const key = String(userId);
  if (reservedUsers.has(key)) return false;
  if (hasActiveGame(key)) return false;
  reservedUsers.add(key);
  return true;
}

function releaseUser(userId) {
  reservedUsers.delete(String(userId));
}

function reservePair(firstId, secondId) {
  if (String(firstId) === String(secondId)) return false;
  if (!reserveUser(firstId)) return false;
  if (!reserveUser(secondId)) {
    releaseUser(firstId);
    return false;
  }
  return true;
}

function releasePair(firstId, secondId) {
  releaseUser(firstId);
  releaseUser(secondId);
}

function scheduleCleanup(gameId) {
  setTimeout(() => {
    const game = games.get(gameId);
    if (!game) return;
    if (game.disconnectTimers) {
      Object.values(game.disconnectTimers).forEach((timer) => clearTimeout(timer));
    }
    if (game.turnTimer) clearTimeout(game.turnTimer);
    games.delete(gameId);
  }, FINISHED_RETENTION_MS).unref?.();
}

function clearGameTimers(game) {
  if (game.turnTimer) {
    clearTimeout(game.turnTimer);
    game.turnTimer = null;
  }
  if (game.disconnectTimers) {
    for (const mark of ['X', 'O']) {
      if (game.disconnectTimers[mark]) {
        clearTimeout(game.disconnectTimers[mark]);
        game.disconnectTimers[mark] = null;
      }
    }
  }
}

function armTurnTimer(game) {
  if (game.finished) return;
  if (game.turnTimer) clearTimeout(game.turnTimer);

  const mark = game.currentTurn;
  const turnMs = game.turnMs || cachedTimings.turnMs;
  game.turnDeadline = Date.now() + turnMs;
  game.turnTimer = setTimeout(() => {
    if (game.finished || game.currentTurn !== mark) return;
    const result = mark === 'X' ? 'player2' : 'player1';
    finishGame(game, result, { forfeit: true, reason: 'TURN_TIMEOUT' }).catch((error) => {
      console.error('[socket] turn timeout settlement failed:', error.message);
    });
  }, turnMs);
  game.turnTimer.unref?.();
}

async function startGame({ mode, first, second }) {
  if (String(first.userId) === String(second.userId)) {
    return null;
  }
  if (hasActiveGame(first.userId) || hasActiveGame(second.userId)) {
    for (const entry of [first, second]) {
      entry.socket.emit('matchmaking:error', {
        error: 'One of the players is already in a match.'
      });
    }
    return null;
  }

  const gameId = generateId();
  const [p1, p2, timings] = await Promise.all([
    loadPlayer(first.userId),
    loadPlayer(second.userId),
    refreshTimings()
  ]);

  const s1 = io.sockets.sockets.get(first.socket.id);
  const s2 = io.sockets.sockets.get(second.socket.id);
  if (!p1 || !p2 || !s1?.connected || !s2?.connected) {
    if (mode === 'ranked') {
      if (s1?.connected) s1.emit('matchmaking:cancelled', { reason: 'PLAYER_LEFT' });
      if (s2?.connected) s2.emit('matchmaking:cancelled', { reason: 'PLAYER_LEFT' });
    } else {
      if (s1?.connected) s1.emit('room:error', { error: 'Your opponent disconnected before the match started.' });
      if (s2?.connected) s2.emit('room:error', { error: 'Your opponent disconnected before the match started.' });
    }
    return null;
  }

  if (hasActiveGame(first.userId) || hasActiveGame(second.userId)) {
    return null;
  }

  const game = {
    id: gameId,
    mode,
    board: Array(9).fill(null),
    currentTurn: 'X',
    moveCount: 0,
    startedAt: Date.now(),
    lastActivity: Date.now(),
    turnMs: timings.turnMs,
    disconnectForfeitMs: timings.disconnectForfeitMs,
    turnDeadline: null,
    turnTimer: null,
    finished: false,
    result: null,
    players: {
      X: { userId: first.userId, socketId: first.socket.id, user: p1, joinedBoard: false },
      O: { userId: second.userId, socketId: second.socket.id, user: p2, joinedBoard: false }
    },
    rematchRequests: new Set(),
    rematchStarting: false,
    disconnectTimers: { X: null, O: null }
  };

  games.set(gameId, game);
  activeGameByUser.set(String(first.userId), gameId);
  activeGameByUser.set(String(second.userId), gameId);

  s1.join(`game:${gameId}`);
  s2.join(`game:${gameId}`);

  const payload = {
    gameId,
    mode,
    player1: p1,
    player2: p2,
    board: game.board,
    currentTurn: 'X',
    moveCount: 0,
    startTime: game.startedAt
  };

  armTurnTimer(game);
  const deadline = game.turnDeadline;

  s1.emit('game:start', { ...payload, yourMark: 'X', turnDeadline: deadline });
  s2.emit('game:start', { ...payload, yourMark: 'O', turnDeadline: deadline });

  return game;
}

async function rewardFor(mode, outcome) {
  return settingsService.rewards(mode, outcome);
}

async function settleWithRetry(params, attempts = 3) {
  let lastError = null;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await rpc('settle_match', params, 'Could not save the match result');
    } catch (error) {
      lastError = error;
      if (error?.code && !['DATABASE_ERROR'].includes(error.code)) break;
      if (attempt < attempts - 1) {
        await new Promise((resolve) => setTimeout(resolve, 150 * (attempt + 1)));
      }
    }
  }
  throw lastError || new Error('Could not save the match result');
}

async function finishGame(game, result, { forfeit = false, reason = null } = {}) {
  if (game.finished) return;
  game.finished = true;
  game.result = result;
  game.lastActivity = Date.now();
  clearGameTimers(game);

  if (activeGameByUser.get(String(game.players.X.userId)) === game.id) {
    activeGameByUser.delete(String(game.players.X.userId));
  }
  if (activeGameByUser.get(String(game.players.O.userId)) === game.id) {
    activeGameByUser.delete(String(game.players.O.userId));
  }

  const mode = game.mode;
  const outcomes = {
    player1: { player1: 'win', player2: 'loss' },
    player2: { player1: 'loss', player2: 'win' },
    draw: { player1: 'draw', player2: 'draw' }
  }[result];
  const [p1RewardBase, p2RewardBase] = await Promise.all([
    rewardFor(mode, outcomes.player1),
    rewardFor(mode, outcomes.player2)
  ]);
  const p1Reward = { ...p1RewardBase, result: outcomes.player1 };
  const p2Reward = { ...p2RewardBase, result: outcomes.player2 };
  const duration = Math.max(0, Math.floor((Date.now() - game.startedAt) / 1000));
  const winnerId =
    result === 'draw'
      ? null
      : result === 'player1'
        ? game.players.X.userId
        : game.players.O.userId;

  let persisted = true;
  const settledSnapshots = {};
  try {
    await settleWithRetry({
      p_game_key: `game:${game.id}`,
      p_player1_id: game.players.X.userId,
      p_player2_id: game.players.O.userId,
      p_winner_id: winnerId,
      p_mode: mode,
      p_result: result,
      p_board_state: normalizedBoard(game.board),
      p_duration_seconds: duration,
      p_xp_p1: p1Reward.xp,
      p_xp_p2: p2Reward.xp,
      p_coins_p1: p1Reward.coins,
      p_coins_p2: p2Reward.coins,
      p_score_p1: p1Reward.score,
      p_score_p2: p2Reward.score,
      p_comeback_win: false
    });
    // Drop user, leaderboard, and public stats caches immediately so all
    // pages and open clients receive synchronized post-match rankings.
    invalidateUserCache(game.players.X.userId);
    invalidateUserCache(game.players.O.userId);
    const playerIds = [game.players.X.userId, game.players.O.userId];
    leaderboardService.invalidateCache(playerIds);
    statsService.invalidateCache();

    // Fetch authoritative settled rows + global positions before notifying players
    // so `user:update`, `game:end`, and `leaderboard:updated` never race.
    try {
      const [{ data }, p1Pos, p2Pos] = await Promise.all([
        admin.from('users').select(SESSION_USER_COLUMNS).in('id', playerIds),
        leaderboardService.userPosition(game.players.X.userId).catch(() => null),
        leaderboardService.userPosition(game.players.O.userId).catch(() => null)
      ]);
      const posMap = new Map([
        [String(game.players.X.userId), p1Pos],
        [String(game.players.O.userId), p2Pos]
      ]);
      for (const row of data || []) {
        const canonical = sessionUser({ ...row, global_rank: posMap.get(String(row.id)) ?? null });
        settledSnapshots[String(row.id)] = canonical;
        realtime.toUser(row.id, 'user:update', { user: canonical });
      }
    } catch (_) {}

    realtime.broadcast('leaderboard:updated', { matchId: game.id, mode, settledAt: Date.now() });
  } catch (error) {
    persisted = false;
    console.error('[socket] match settlement failed:', error.message);
  }

  const p1Settled = settledSnapshots[String(game.players.X.userId)] || null;
  const p2Settled = settledSnapshots[String(game.players.O.userId)] || null;

  io.to(`game:${game.id}`).emit('game:end', {
    gameId: game.id,
    result,
    winner: result === 'draw' ? null : result === 'player1' ? 'X' : 'O',
    board: game.board,
    forfeit,
    reason,
    persisted,
    duration,
    rewards: {
      player1: p1Reward,
      player2: p2Reward
    },
    players: {
      player1: p1Settled ? {
        id: p1Settled.id,
        score: p1Settled.score,
        rank_title: p1Settled.rank_title,
        rank: p1Settled.rank,
        global_rank: p1Settled.global_rank,
        level: p1Settled.level,
        xp: p1Settled.xp,
        xp_to_next: p1Settled.xp_to_next,
        wins: p1Settled.wins,
        losses: p1Settled.losses,
        draws: p1Settled.draws
      } : null,
      player2: p2Settled ? {
        id: p2Settled.id,
        score: p2Settled.score,
        rank_title: p2Settled.rank_title,
        rank: p2Settled.rank,
        global_rank: p2Settled.global_rank,
        level: p2Settled.level,
        xp: p2Settled.xp,
        xp_to_next: p2Settled.xp_to_next,
        wins: p2Settled.wins,
        losses: p2Settled.losses,
        draws: p2Settled.draws
      } : null
    }
  });

  for (const mark of ['X', 'O']) {
    const player = game.players[mark];
    const socket = io.sockets.sockets.get(player.socketId);
    if (!socket) continue;
    socket.emit('game:finished', {
      gameId: game.id,
      result:
        mark === 'X'
          ? result
          : result === 'draw'
            ? 'draw'
            : result === 'player1'
              ? 'player2'
              : 'player1'
    });
  }

  scheduleCleanup(game.id);
}

function removeQueueBySocket(socketId) {
  for (let index = matchmakingQueue.length - 1; index >= 0; index -= 1) {
    if (matchmakingQueue[index].socketId === socketId) matchmakingQueue.splice(index, 1);
  }
}

function removeQueueByUser(userId) {
  const key = String(userId);
  for (let index = matchmakingQueue.length - 1; index >= 0; index -= 1) {
    if (matchmakingQueue[index].userId === key) matchmakingQueue.splice(index, 1);
  }
}

/**
 * Ends every live game, queue slot and hosted room that belongs to one account.
 * A banned player forfeits the match so the opponent is never punished, and
 * the opponent sees a normal game-over result.
 */
function terminateUserGames(userId, { reason = 'BANNED' } = {}) {
  const key = String(userId);
  removeQueueByUser(key);

  for (const [code, room] of rooms) {
    if (room.hostUserId === key) {
      rooms.delete(code);
      clearRoomInvites(code);
    }
  }

  const game = activeGameForUser(key);
  if (!game) return 0;

  const mark = String(game.players.X.userId) === key ? 'X' : 'O';
  const result = mark === 'X' ? 'player2' : 'player1';
  finishGame(game, result, { forfeit: true, reason }).catch((error) => {
    console.error('[socket] banned-player forfeit failed:', error.message);
  });
  return 1;
}

function pumpMatchmakingQueue() {
  let paired = false;

  for (let i = 0; i < matchmakingQueue.length; i += 1) {
    const first = matchmakingQueue[i];
    if (!socketIsLive(first.socketId) || hasActiveGame(first.userId)) {
      matchmakingQueue.splice(i, 1);
      i -= 1;
      continue;
    }

    let secondIndex = -1;
    for (let j = i + 1; j < matchmakingQueue.length; j += 1) {
      const candidate = matchmakingQueue[j];
      if (!socketIsLive(candidate.socketId) || hasActiveGame(candidate.userId)) {
        matchmakingQueue.splice(j, 1);
        j -= 1;
        continue;
      }
      if (candidate.userId === first.userId) continue;
      secondIndex = j;
      break;
    }

    if (secondIndex === -1) continue;

    const second = matchmakingQueue[secondIndex];
    if (!reservePair(first.userId, second.userId)) continue;

    for (let index = matchmakingQueue.length - 1; index >= 0; index -= 1) {
      if (matchmakingQueue[index] === first || matchmakingQueue[index] === second) {
        matchmakingQueue.splice(index, 1);
      }
    }

    const firstSocket = io.sockets.sockets.get(first.socketId);
    const secondSocket = io.sockets.sockets.get(second.socketId);
    if (!firstSocket || !secondSocket) {
      releasePair(first.userId, second.userId);
      continue;
    }

    paired = true;
    startGame({
      mode: 'ranked',
      first: { socket: firstSocket, userId: first.userId },
      second: { socket: secondSocket, userId: second.userId }
    })
      .catch((error) => {
        console.error('[socket] startGame failed:', error.message);
        firstSocket.emit('matchmaking:error', { error: 'Could not start the match. Please try again.' });
        secondSocket.emit('matchmaking:error', { error: 'Could not start the match. Please try again.' });
      })
      .finally(() => {
        releasePair(first.userId, second.userId);
      });

    i = -1;
  }

  return paired;
}

function handleDisconnect(socket) {
  removeQueueBySocket(socket.id);

  for (const [code, room] of rooms) {
    if (room.hostSocketId === socket.id) {
      const nextHostSocketId = presence
        .socketsFor(room.hostUserId)
        .find((id) => id !== socket.id && socketIsLive(id));
      if (nextHostSocketId) {
        room.hostSocketId = nextHostSocketId;
        room.hostDisconnectedAt = null;
        io.sockets.sockets.get(nextHostSocketId)?.join(`room:${code}`);
      } else {
        room.hostSocketId = null;
        room.hostDisconnectedAt = Date.now();
      }
    }
  }

  const game = activeGameForUser(socket.user.id);
  if (!game) return;

  for (const mark of ['X', 'O']) {
    const player = game.players[mark];
    if (player.socketId !== socket.id) continue;
    if (game.disconnectTimers[mark]) clearTimeout(game.disconnectTimers[mark]);

    const baseForfeitMs = game.disconnectForfeitMs || cachedTimings.disconnectForfeitMs;
    const isInitialHandoff = !player.joinedBoard && game.moveCount === 0 && (Date.now() - game.startedAt) < 25_000;
    const forfeitMs = isInitialHandoff ? Math.max(baseForfeitMs, INITIAL_HANDOFF_GRACE_MS) : baseForfeitMs;

    game.disconnectTimers[mark] = setTimeout(() => {
      if (game.finished) return;
      if (game.players[mark].socketId !== socket.id) return;
      const opponent = mark === 'X' ? 'O' : 'X';
      finishGame(game, opponent === 'X' ? 'player1' : 'player2', {
        forfeit: true,
        reason: 'DISCONNECT'
      }).catch((error) => {
        console.error('[socket] forfeit failed:', error.message);
      });
    }, forfeitMs);
    game.disconnectTimers[mark].unref?.();
  }
}

function gameForUser(gameId, userId, { allowFinished = false } = {}) {
  const id = String(gameId || '');
  let game = id ? games.get(id) : null;
  let mark = null;

  if (game) {
    for (const candidate of ['X', 'O']) {
      if (String(game.players[candidate].userId) === String(userId)) {
        mark = candidate;
        break;
      }
    }
    if (mark && (allowFinished || !game.finished)) return { game, mark };
  }

  if (!allowFinished) {
    game = activeGameForUser(userId);
    if (!game) return null;
    for (const candidate of ['X', 'O']) {
      if (String(game.players[candidate].userId) === String(userId)) {
        return { game, mark: candidate };
      }
    }
  }

  return null;
}

function setupGameHandlers(socketServer) {
  io = socketServer;

  io.on('connection', (socket) => {
    const user = socket.user;

    for (const room of rooms.values()) {
      if (room.hostUserId === String(user.id) && !room.hostSocketId) {
        room.hostSocketId = socket.id;
        room.hostDisconnectedAt = null;
        socket.join(`room:${room.code}`);
      }
    }

    const matchmakingLimiter = createRateLimiter({ minIntervalMs: 1500, windowMs: 60_000, max: 20 });
    const moveLimiter = createRateLimiter({ minIntervalMs: 0, windowMs: 10_000, max: 40 });
    const gameChatLimiter = createRateLimiter({ minIntervalMs: 1000, windowMs: 60_000, max: 30 });
    const inviteLimiter = createRateLimiter({ minIntervalMs: 4000, windowMs: 60_000, max: 12 });
    const rematchLimiter = createRateLimiter({ minIntervalMs: 1800, windowMs: 60_000, max: 10 });
    const roomLimiter = createRateLimiter({ minIntervalMs: 1500, windowMs: 60_000, max: 20 });
    const stateLimiter = createRateLimiter({ minIntervalMs: 300, windowMs: 60_000, max: 40 });

    socket.on('register', (data, ack) => {
      if (typeof data === 'function') {
        ack = data;
      }
      if (typeof ack === 'function') ack({ ok: true, user: playerView(user) });
      socket.emit('registered', { ok: true, user: playerView(user) });
    });

    socket.on('stats:getOnline', () => {
      socket.emit('stats:online', { count: presence.count() });
    });

    socket.on('matchmaking:join', async (data = {}) => {
      if (!matchmakingLimiter()) {
        socket.emit('matchmaking:error', { error: 'Please wait a moment before searching again.' });
        return;
      }

      if (data.mode === 'friendly') {
        socket.emit('matchmaking:error', { error: 'Create or join a friend room instead.' });
        return;
      }

      try {
        await restrictionService.assertAllowed(user.id, 'matchmaking');
      } catch (error) {
        socket.emit('matchmaking:error', { error: error.message });
        return;
      }

      if (hasActiveGame(user.id)) {
        socket.emit('matchmaking:error', {
          error: 'You are already in a match. Finish it before searching again.'
        });
        return;
      }

      const timings = await refreshTimings();
      if (!socket.connected) return;
      if (hasActiveGame(user.id)) {
        socket.emit('matchmaking:error', {
          error: 'You are already in a match. Finish it before searching again.'
        });
        return;
      }

      const existing = matchmakingQueue.find((entry) => entry.userId === String(user.id));
      if (existing) {
        const previousSocketId = existing.socketId;
        existing.socketId = socket.id;
        existing.joinedAt = Date.now();
        existing.maxWaitMs = timings.queueMaxMs;
        if (previousSocketId && previousSocketId !== socket.id) {
          io.to(previousSocketId).emit('matchmaking:cancelled', { reason: 'REPLACED' });
        }
        const pos = matchmakingQueue.indexOf(existing) + 1;
        socket.emit('matchmaking:searching', { position: pos, mode: 'ranked' });
        pumpMatchmakingQueue();
        return;
      }

      matchmakingQueue.push({
        socketId: socket.id,
        userId: String(user.id),
        joinedAt: Date.now(),
        maxWaitMs: timings.queueMaxMs
      });
      socket.emit('matchmaking:searching', { position: matchmakingQueue.length, mode: 'ranked' });
      pumpMatchmakingQueue();
    });

    socket.on('matchmaking:cancel', () => {
      removeQueueByUser(user.id);
      socket.emit('matchmaking:cancelled', { reason: 'CANCELLED' });
    });

    socket.on('room:create', async (data = {}) => {
      if (!roomLimiter()) {
        socket.emit('room:error', { error: 'Please wait a moment before creating another room.' });
        return;
      }
      try {
        await restrictionService.assertAllowed(user.id, 'matchmaking');
      } catch (error) {
        socket.emit('room:error', { error: error.message });
        return;
      }
      if (hasActiveGame(user.id)) {
        socket.emit('room:error', { error: 'You are already in a match.' });
        return;
      }
      if (data?.reuse) {
        for (const [code, room] of rooms) {
          if (room.hostUserId === String(user.id) && !room.starting) {
            room.hostSocketId = socket.id;
            room.hostDisconnectedAt = null;
            room.createdAt = Date.now();
            socket.join(`room:${code}`);
            socket.emit('room:created', { code });
            return;
          }
        }
      }
      for (const [code, room] of rooms) {
        if (room.hostUserId === String(user.id)) {
          rooms.delete(code);
          clearRoomInvites(code);
        }
      }
      const code = generateRoomCode();
      rooms.set(code, {
        code,
        hostSocketId: socket.id,
        hostUserId: String(user.id),
        hostUsername: user.username,
        createdAt: Date.now(),
        hostDisconnectedAt: null,
        starting: false
      });
      socket.join(`room:${code}`);
      socket.emit('room:created', { code });
    });

    socket.on('room:join', async (data = {}) => {
      if (!roomLimiter()) {
        socket.emit('room:error', { error: 'Please wait a moment before trying again.' });
        return;
      }
      try {
        await restrictionService.assertAllowed(user.id, 'matchmaking');
      } catch (error) {
        socket.emit('room:error', { error: error.message });
        return;
      }
      const code = String(data.code || '').trim().toUpperCase();
      const room = rooms.get(code);
      if (!room) return socket.emit('room:error', { error: 'Room not found' });
      if (room.starting) {
        return socket.emit('room:error', { error: 'This match is already starting.' });
      }
      if (room.hostUserId === String(user.id)) {
        return socket.emit('room:error', { error: 'You are already hosting this room' });
      }
      if (hasActiveGame(user.id) || hasActiveGame(room.hostUserId)) {
        return socket.emit('room:error', { error: 'One of the players is already in a match.' });
      }

      let hostSocket = room.hostSocketId && socketIsLive(room.hostSocketId)
        ? io.sockets.sockets.get(room.hostSocketId)
        : null;
      if (!hostSocket) {
        const fallbackId = presence.socketsFor(room.hostUserId).find((id) => socketIsLive(id));
        hostSocket = fallbackId ? io.sockets.sockets.get(fallbackId) : null;
        if (hostSocket) {
          room.hostSocketId = hostSocket.id;
          room.hostDisconnectedAt = null;
        }
      }
      if (!hostSocket) {
        return socket.emit('room:error', { error: 'The host is reconnecting. Try again in a moment.' });
      }

      if (!reservePair(room.hostUserId, user.id)) {
        return socket.emit('room:error', { error: 'One of the players is already in a match.' });
      }

      room.starting = true;
      startGame({
        mode: 'friendly',
        first: { socket: hostSocket, userId: room.hostUserId },
        second: { socket, userId: String(user.id) }
      })
        .then((game) => {
          if (!game) {
            room.starting = false;
            return;
          }

          const accepted = pendingInvites.get(inviteKey(code, user.id));
          if (accepted) {
            pendingInvites.delete(inviteKey(code, user.id));
            presence.socketsFor(room.hostUserId).forEach((socketId) => {
              io.to(socketId).emit('room:inviteAccepted', {
                roomCode: code,
                inviteId: accepted.inviteId,
                friendId: user.id,
                username: user.username
              });
            });
          }

          rooms.delete(code);
          clearRoomInvites(code);
          for (const playerId of [room.hostUserId, String(user.id)]) {
            io.to(`user:${playerId}`).emit('room:matchStarted', {
              gameId: game.id,
              roomCode: code,
              mode: game.mode
            });
          }
        })
        .catch((error) => {
          room.starting = false;
          console.error('[socket] room start failed:', error.message);
          socket.emit('room:error', { error: 'Could not start the friendly match.' });
          hostSocket.emit('room:error', { error: 'Could not start the friendly match.' });
        })
        .finally(() => {
          releasePair(room.hostUserId, user.id);
        });
    });

    socket.on('room:invite', async (data = {}) => {
      if (!inviteLimiter()) {
        socket.emit('room:error', { error: 'Please wait before sending another invite.' });
        return;
      }
      try {
        const friendId = Number(data.friendId);
        if (!Number.isInteger(friendId) || friendId <= 0) {
          return socket.emit('room:error', { error: 'Choose a friend to invite' });
        }
        if (friendId === Number(user.id)) {
          return socket.emit('room:error', { error: 'You cannot invite yourself' });
        }

        let room = null;
        for (const candidate of rooms.values()) {
          if (candidate.hostUserId === String(user.id)) {
            room = candidate;
            break;
          }
        }
        if (!room) return socket.emit('room:error', { error: 'Create a room first' });

        const friends = await friendService.areFriends(user.id, friendId);
        if (!friends) return socket.emit('room:error', { error: 'You can only invite friends' });
        if (await friendService.isBlocked(user.id, friendId)) {
          return socket.emit('room:error', { error: 'You cannot invite this player' });
        }
        if (await friendService.isBlocked(friendId, user.id)) {
          return socket.emit('room:error', { error: 'This player is not accepting invites' });
        }
        if (hasActiveGame(friendId)) {
          return socket.emit('room:error', { error: 'This player is already in a match' });
        }

        const targetSettings = await userService.getSettings(friendId);
        if (targetSettings.match_invites === false) {
          return socket.emit('room:error', { error: 'This player does not accept match invites' });
        }

        const key = inviteKey(room.code, friendId);
        const existing = pendingInvites.get(key);
        if (existing && Date.now() - existing.createdAt < INVITE_TTL_MS) {

          socket.emit('room:invitedSent', {
            roomCode: room.code,
            inviteId: existing.inviteId,
            deduped: true
          });
          return;
        }

        const inviteId = crypto.randomBytes(6).toString('hex');
        pendingInvites.set(key, {
          inviteId,
          roomCode: room.code,
          hostId: String(user.id),
          friendId: String(friendId),
          createdAt: Date.now()
        });

        await notificationService.create({
          userId: friendId,
          type: 'match',
          title: 'Match Invite',
          description: `${user.username} invited you to a friendly match!`,
          actionData: {
            room_code: room.code,
            invite_id: inviteId,
            host_id: user.id,
            host_name: user.username
          }
        });

        const sockets = presence.socketsFor(friendId);
        sockets.forEach((socketId) => {
          io.to(socketId).emit('room:invited', {
            inviteId,
            senderName: user.username,
            senderId: user.id,
            sender: playerView(user),
            roomCode: room.code,
            expiresAt: Date.now() + INVITE_TTL_MS
          });
        });
        socket.emit('room:invitedSent', { roomCode: room.code, inviteId });
      } catch (error) {
        console.error('[socket] room:invite failed:', error.message);
        socket.emit('room:error', { error: 'Could not send the invite' });
      }
    });

    socket.on('room:invite:decline', (data = {}) => {
      if (!inviteLimiter()) return;
      const roomCode = String(data.roomCode || '').trim().toUpperCase();
      if (!roomCode) return;
      const key = inviteKey(roomCode, user.id);
      const invite = pendingInvites.get(key);
      if (!invite) return;
      pendingInvites.delete(key);
      presence.socketsFor(invite.hostId).forEach((socketId) => {
        io.to(socketId).emit('room:inviteDeclined', {
          roomCode,
          inviteId: invite.inviteId,
          friendId: user.id,
          username: user.username
        });
      });
      socket.emit('room:invite:declined', { roomCode });
    });

    socket.on('game:current', () => {
      if (!stateLimiter()) return;
      const game = activeGameForUser(user.id);
      socket.emit('game:current', game ? { gameId: game.id, mode: game.mode } : { gameId: null });
    });

    socket.on('game:rejoin', (data = {}) => {
      const match = gameForUser(data.gameId, user.id);
      if (!match) {
        return socket.emit('game:rejoinError', { error: 'Game not found or already ended' });
      }
      const { game, mark } = match;
      if (game.disconnectTimers[mark]) {
        clearTimeout(game.disconnectTimers[mark]);
        game.disconnectTimers[mark] = null;
      }
      game.players[mark].socketId = socket.id;
      game.players[mark].joinedBoard = true;
      game.lastActivity = Date.now();
      socket.join(`game:${game.id}`);
      socket.emit('game:rejoined', {
        gameId: game.id,
        mode: game.mode,
        yourMark: mark,
        player1: game.players.X.user,
        player2: game.players.O.user,
        board: game.board,
        currentTurn: game.currentTurn,
        moveCount: game.moveCount,
        isOver: game.finished,
        turnDeadline: game.turnDeadline,
        startTime: game.startedAt
      });

      socket.to(`game:${game.id}`).emit('game:opponentRejoined', { gameId: game.id, username: user.username });
    });

    socket.on('game:forfeit', (data = {}) => {
      const match = gameForUser(data.gameId, user.id);
      if (!match) return;
      const { game, mark } = match;
      if (game.finished) return;
      const result = mark === 'X' ? 'player2' : 'player1';
      finishGame(game, result, { forfeit: true, reason: 'FORFEIT' }).catch((error) => {
        console.error('[socket] forfeit failed:', error.message);
      });
    });

    socket.on('game:move', (data = {}) => {
      if (!moveLimiter()) {
        limited(socket, 'game:move');
        return;
      }
      const match = gameForUser(data.gameId, user.id);
      if (!match) {
        socket.emit('game:invalidMove', { error: 'That game is no longer active.' });
        return;
      }
      const { game, mark } = match;

      if (game.finished) {
        socket.emit('game:invalidMove', { error: 'This match has already ended.' });
        return;
      }
      if (game.currentTurn !== mark) {
        socket.emit('game:invalidMove', {
          error: 'It is not your turn.',
          board: game.board,
          currentTurn: game.currentTurn
        });
        return;
      }

      const cell = Number(data.cellIndex);
      if (!Number.isInteger(cell) || cell < 0 || cell > 8) {
        socket.emit('game:invalidMove', { error: 'Invalid cell.' });
        return;
      }
      if (game.board[cell] !== null) {
        socket.emit('game:invalidMove', { error: 'That cell is already taken.' });
        return;
      }

      game.board[cell] = mark;
      game.players[mark].joinedBoard = true;
      game.moveCount += 1;
      game.lastActivity = Date.now();

      const winner = winnerMark(game.board);
      if (winner) {
        finishGame(game, winner === 'X' ? 'player1' : 'player2').catch((error) => {
          console.error('[socket] finishGame failed:', error.message);
        });
        return;
      }
      if (game.moveCount >= 9) {
        finishGame(game, 'draw').catch((error) => {
          console.error('[socket] finishGame failed:', error.message);
        });
        return;
      }

      game.currentTurn = mark === 'X' ? 'O' : 'X';
      armTurnTimer(game);
      io.to(`game:${game.id}`).emit('game:state', {
        board: game.board,
        currentTurn: game.currentTurn,
        moveCount: game.moveCount,
        lastMove: cell,
        lastMoveBy: mark,
        turnDeadline: game.turnDeadline
      });
    });

    socket.on('game:chat', async (data = {}) => {
      if (!gameChatLimiter()) {
        socket.emit('game:chatError', { error: 'Please wait before sending another message.' });
        return;
      }
      const match = gameForUser(data.gameId, user.id);
      if (!match) return;
      try {
        await restrictionService.assertAllowed(user.id, 'chat');
        const chatCfg = await settingsService.chat().catch(() => null);
        const message = chatService.validateMessage(data.message, chatCfg?.maxWords);
        await chatService.applyModerationPolicy(message);
        io.to(`game:${match.game.id}`).emit('game:chatMessage', {
          userId: user.id,
          senderId: user.id,
          username: user.username,
          avatar_url: user.avatar_url,
          avatar_emoji: user.avatar_emoji,
          message,
          time: 'just now',
          timestamp: Date.now()
        });
      } catch (error) {
        socket.emit('game:chatError', { error: error.message });
      }
    });

    socket.on('game:rematch', async (data = {}) => {
      if (!rematchLimiter()) {
        socket.emit('game:rematchError', {
          gameId: data?.gameId || null,
          error: 'Please wait before requesting another rematch.'
        });
        return;
      }

      const initialMatch = gameForUser(data.gameId, user.id, { allowFinished: true });
      if (!initialMatch || !initialMatch.game.finished) return;
      if (initialMatch.game.rematchStarting) {
        socket.emit('game:rematchQueued', { gameId: initialMatch.game.id, status: 'starting' });
        return;
      }

      try {
        const banStatus = await banService.getStatus(user.id);
        if (banStatus?.banned) {
          socket.emit('game:rematchError', {
            gameId: initialMatch.game.id,
            error: 'Your account is banned and cannot start a rematch.'
          });
          return;
        }
        await restrictionService.assertAllowed(user.id, 'matchmaking');
      } catch (error) {
        socket.emit('game:rematchError', {
          gameId: initialMatch.game.id,
          error: error.message || 'You are restricted from matchmaking.'
        });
        return;
      }

      const match = gameForUser(data.gameId, user.id, { allowFinished: true });
      if (!match) return;
      const { game } = match;
      if (!game.finished) return;
      if (game.rematchStarting) {
        socket.emit('game:rematchQueued', { gameId: game.id, status: 'starting' });
        return;
      }

      const requesterId = String(user.id);
      if (game.rematchRequests.has(requesterId)) {
        socket.emit('game:rematchQueued', {
          gameId: game.id,
          status: 'waiting',
          requestedBy: user.id
        });
        return;
      }

      game.rematchRequests.add(requesterId);
      const opponentMark = String(game.players.X.userId) === String(user.id) ? 'O' : 'X';
      const opponent = game.players[opponentMark];

      presence.socketsFor(opponent.userId).forEach((socketId) => {
        io.to(socketId).emit('game:rematchRequested', {
          gameId: game.id,
          by: user.username,
          requestedBy: user.id
        });
      });

      if (game.rematchRequests.size < 2) {
        socket.emit('game:rematchQueued', {
          gameId: game.id,
          status: 'waiting',
          requestedBy: user.id
        });
        return;
      }

      game.rematchStarting = true;
      try {
        const opponentBan = await banService.getStatus(opponent.userId);
        if (opponentBan?.banned) {
          game.rematchStarting = false;
          game.rematchRequests.clear();
          socket.emit('game:rematchError', {
            gameId: game.id,
            error: 'Your opponent is unavailable for a rematch.'
          });
          return;
        }
        await restrictionService.assertAllowed(opponent.userId, 'matchmaking');
      } catch (_) {
        game.rematchStarting = false;
        game.rematchRequests.clear();
        socket.emit('game:rematchError', {
          gameId: game.id,
          error: 'Your opponent is currently restricted from matchmaking.'
        });
        return;
      }

      const oldX = game.players.X;
      const oldO = game.players.O;
      const firstSocket = io.sockets.sockets.get(oldO.socketId) || io.sockets.sockets.get(presence.socketsFor(oldO.userId)[0]);
      const secondSocket = io.sockets.sockets.get(oldX.socketId) || io.sockets.sockets.get(presence.socketsFor(oldX.userId)[0]);

      if (!firstSocket || !secondSocket) {
        game.rematchStarting = false;
        game.rematchRequests.clear();
        const errPayload = { gameId: game.id, error: 'Your opponent disconnected. Start a new match.' };
        socket.emit('game:rematchUnavailable', errPayload);
        return;
      }

      if (!reservePair(oldO.userId, oldX.userId)) {
        game.rematchStarting = false;
        game.rematchRequests.clear();
        socket.emit('game:rematchError', {
          gameId: game.id,
          error: 'A rematch could not be started. Please try again.'
        });
        return;
      }

      startGame({
        mode: game.mode,
        first: { socket: firstSocket, userId: oldO.userId },
        second: { socket: secondSocket, userId: oldX.userId }
      })
        .then((started) => {
          if (started) return;
          game.rematchRequests.clear();
          const errPayload = { gameId: game.id, error: 'Your opponent disconnected. Start a new match.' };
          if (firstSocket?.connected) firstSocket.emit('game:rematchUnavailable', errPayload);
          if (secondSocket?.connected) secondSocket.emit('game:rematchUnavailable', errPayload);
        })
        .catch((error) => {
          console.error('[socket] rematch failed:', error.message);
          const errPayload = { gameId: game.id, error: 'Could not start the rematch.' };
          if (firstSocket?.connected) firstSocket.emit('game:rematchError', errPayload);
          if (secondSocket?.connected) secondSocket.emit('game:rematchError', errPayload);
        })
        .finally(() => {
          game.rematchStarting = false;
          releasePair(oldO.userId, oldX.userId);
        });
    });

    socket.on('game:exitLobby', (data = {}) => {
      const match = gameForUser(data.gameId, user.id, { allowFinished: true });
      if (!match) return;
      const { game } = match;
      if (!game.finished) return;

      const leaverId = String(user.id);
      game.rematchRequests.delete(leaverId);

      const opponentMark = String(game.players.X.userId) === leaverId ? 'O' : 'X';
      const opponent = game.players[opponentMark];
      if (opponent && game.rematchRequests.has(String(opponent.userId))) {
        game.rematchRequests.clear();
        presence.socketsFor(opponent.userId).forEach((socketId) => {
          io.to(socketId).emit('game:rematchUnavailable', {
            gameId: game.id,
            error: `${user.username || 'Your opponent'} exited to the lobby.`
          });
        });
      }
      socket.leave(`game:${game.id}`);
    });

    socket.on('disconnect', () => {
      handleDisconnect(socket);
    });
  });

  const sweeper = setInterval(() => {
    const now = Date.now();

    for (let index = matchmakingQueue.length - 1; index >= 0; index -= 1) {
      const entry = matchmakingQueue[index];
      const maxWaitMs = entry.maxWaitMs || cachedTimings.queueMaxMs;
      const expired = now - entry.joinedAt > maxWaitMs;
      if (expired || !socketIsLive(entry.socketId)) {
        matchmakingQueue.splice(index, 1);
        if (expired) {
          io.to(entry.socketId).emit('matchmaking:timeout', {
            error: 'No opponent was found. Please try again.'
          });
        }
      }
    }

    for (const [code, room] of rooms) {
      if (room.hostDisconnectedAt) {
        const fallbackId = presence.socketsFor(room.hostUserId).find((id) => socketIsLive(id));
        if (fallbackId) {
          room.hostSocketId = fallbackId;
          room.hostDisconnectedAt = null;
          io.sockets.sockets.get(fallbackId)?.join(`room:${code}`);
        }
      }
      const emptyTooLong =
        room.hostDisconnectedAt && now - room.hostDisconnectedAt > 60_000;
      if (emptyTooLong || now - room.createdAt > 5 * 60_000) {
        rooms.delete(code);
        clearRoomInvites(code);
      }
    }

    for (const [key, invite] of pendingInvites) {
      if (now - invite.createdAt > INVITE_TTL_MS) pendingInvites.delete(key);
    }

    for (const [id, game] of games) {
      if (game.finished) {

        if (now - game.lastActivity > 10 * 60_000) games.delete(id);
        continue;
      }

      if (now - game.lastActivity > ABANDONED_GAME_MS) {
        clearGameTimers(game);
        game.finished = true;
        activeGameByUser.delete(String(game.players.X.userId));
        activeGameByUser.delete(String(game.players.O.userId));
        games.delete(id);
      }
    }
  }, 30_000);
  sweeper.unref?.();
}

function liveGameView(game) {
  return {
    id: game.id,
    mode: game.mode,
    board: game.board,
    currentTurn: game.currentTurn,
    moveCount: game.moveCount,
    startedAt: game.startedAt,
    lastActivity: game.lastActivity,
    turnDeadline: game.turnDeadline,
    durationSeconds: Math.max(0, Math.floor((Date.now() - game.startedAt) / 1000)),
    players: {
      X: game.players.X.user,
      O: game.players.O.user
    },
    playerIds: [game.players.X.userId, game.players.O.userId]
  };
}

function liveGames() {
  return [...games.values()]
    .filter((game) => !game.finished)
    .map(liveGameView)
    .sort((a, b) => b.startedAt - a.startedAt);
}

function cancelLiveGame(gameId, { reason = 'Cancelled by an administrator', actor = null } = {}) {
  const game = games.get(String(gameId));
  if (!game || game.finished) return null;
  const snapshot = liveGameView(game);
  game.finished = true;
  game.result = null;
  game.lastActivity = Date.now();
  clearGameTimers(game);

  activeGameByUser.delete(String(game.players.X.userId));
  activeGameByUser.delete(String(game.players.O.userId));

  const payload = {
    gameId: game.id,
    result: null,
    cancelled: true,
    reason,
    board: game.board,
    persisted: false,
    rewards: null,
    cancelledBy: actor?.username || 'Administrator'
  };
  if (io) {
    io.to(`game:${game.id}`).emit('game:end', payload);
    for (const mark of ['X', 'O']) {
      presence.socketsFor(game.players[mark].userId).forEach((socketId) => {
        io.to(socketId).emit('game:cancelled', payload);
      });
    }
  }

  scheduleCleanup(game.id);
  return snapshot;
}

function activeState() {
  return {
    onlineUsers: presence.count(),
    matchmakingQueue: matchmakingQueue.length,
    activeGames: [...games.values()].filter((game) => !game.finished).length,
    openRooms: rooms.size
  };
}

// Queue metadata for the operations console. No socket ids leave the server.
function matchmakingSnapshot() {
  const now = Date.now();
  return matchmakingQueue.map((entry, index) => ({
    position: index + 1,
    userId: entry.userId,
    joinedAt: new Date(entry.joinedAt).toISOString(),
    waitingSeconds: Math.max(0, Math.floor((now - entry.joinedAt) / 1000))
  }));
}

module.exports = {
  setupGameHandlers,
  activeState,
  liveGames,
  cancelLiveGame,
  matchmakingSnapshot,
  terminateUserGames
};
