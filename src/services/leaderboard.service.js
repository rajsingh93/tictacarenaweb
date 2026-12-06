'use strict';

const { admin, many, rpc } = require('../utils/db');
const { ApiError } = require('../utils/ApiError');
const { ladderEntry, ladderSelf } = require('../utils/mappers');
const { rankTitleForScore } = require('../utils/rank');

const TYPES = ['global', 'weekly', 'monthly', 'friends'];
const MAX_PLAYERS = 50;

const LADDER_CACHE = new Map();
const LADDER_PROMISES = new Map();
const LADDER_CACHE_TTL = 30 * 1000;

// Weekly and monthly rows carry period points in `score`; rank is based on the
// player's overall rating, so resolve that separately before assigning a tier.
async function applyRatingRanks(players, selected) {
  if (!players.length || (selected !== 'weekly' && selected !== 'monthly')) return players;
  try {
    const rows = await many(
      admin
        .from('users')
        .select('id, score, rank_title')
        .in('id', players.map((player) => player.id)),
      'Could not load player ratings'
    );
    const byId = new Map(rows.map((row) => [String(row.id), row]));
    return players.map((player) => {
      const row = byId.get(String(player.id));
      if (!row) return player;
      return {
        ...player,
        rating: row.score,
        rank_title: rankTitleForScore(row.score, player.rank_title)
      };
    });
  } catch {
    return players;
  }
}

async function fetchCachedLadder(selected) {
  const cached = LADDER_CACHE.get(selected);
  if (cached && Date.now() - cached.at < LADDER_CACHE_TTL) {
    return cached.players;
  }
  if (LADDER_PROMISES.has(selected)) return LADDER_PROMISES.get(selected);

  const promise = (async () => {
    try {
      const data = await rpc(
        'get_leaderboard',
        { p_type: selected, p_user_id: 0 },
        'Could not load the leaderboard'
      );
      if (!data) throw ApiError.internal('Leaderboard is unavailable');
      const players = await applyRatingRanks(
        (data.players || []).slice(0, MAX_PLAYERS).map(ladderEntry),
        selected
      );
      LADDER_CACHE.set(selected, { players, at: Date.now() });
      return players;
    } finally {
      LADDER_PROMISES.delete(selected);
    }
  })();
  LADDER_PROMISES.set(selected, promise);
  return promise;
}

async function topPlayers(type = 'global', limit = 5) {
  const selected = TYPES.includes(type) ? type : 'global';
  try {
    const players = await fetchCachedLadder(selected);
    return players.slice(0, limit);
  } catch {
    return LADDER_CACHE.get(selected)?.players?.slice(0, limit) || [];
  }
}

async function get(user, type) {
  const selected = TYPES.includes(type) ? type : 'global';
  if ((!user || !user.id) && selected !== 'friends') {
    const players = await fetchCachedLadder(selected);
    return {
      type: selected,
      players,
      myRank: null,
      myUser: null
    };
  }
  const data = await rpc(
    'get_leaderboard',
    { p_type: selected, p_user_id: user?.id || 0 },
    'Could not load the leaderboard'
  );
  if (!data) throw ApiError.internal('Leaderboard is unavailable');
  const players = await applyRatingRanks(
    (data.players || []).slice(0, MAX_PLAYERS).map(ladderEntry),
    selected
  );
  if (selected !== 'friends') {
    LADDER_CACHE.set(selected, { players, at: Date.now() });
  }
  return {
    type: selected,
    players,
    myRank: data.myRank ?? null,
    myUser: user ? ladderSelf(data.myUser) : null
  };
}

function invalidateCache() {
  LADDER_CACHE.clear();
  LADDER_PROMISES.clear();
}

module.exports = { get, topPlayers, invalidateCache, MAX_PLAYERS };
