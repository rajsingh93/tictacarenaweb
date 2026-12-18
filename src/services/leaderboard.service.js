'use strict';

const { admin, many, rpc } = require('../utils/db');
const { ApiError } = require('../utils/ApiError');
const { ladderEntry, ladderSelf, compactRank } = require('../utils/mappers');
const banService = require('./ban.service');

/** Banned accounts never sit on a public ladder as normal active players. */
async function withoutBanned(players) {
  const banned = await banService.bannedIds().catch(() => new Set());
  if (!banned.size) return players;
  return players.filter((player) => !banned.has(String(player.id)));
}

const TYPES = ['global', 'weekly', 'monthly', 'friends'];
const MAX_PLAYERS = 50;

const LADDER_CACHE = new Map();
const LADDER_PROMISES = new Map();
const LADDER_CACHE_TTL = 30 * 1000;

const POS_CACHE = new Map();
const POS_PROMISES = new Map();
const POS_CACHE_TTL = 15 * 1000;

function normalizePositions(players) {
  const seenIds = new Set();
  const list = [];
  for (const player of players || []) {
    const idKey = String(player?.id ?? '');
    if (!idKey || seenIds.has(idKey)) continue;
    seenIds.add(idKey);
    list.push({
      ...player,
      globalRank: list.length + 1
    });
  }
  return list;
}

// Weekly and monthly rows carry period points in `score`; rank is based on the
// player's overall rating (`rating_score`), resolved cleanly without stale overrides.
async function applyRatingRanks(players, selected) {
  const normalized = normalizePositions(players);
  if (!normalized.length || (selected !== 'weekly' && selected !== 'monthly')) {
    return normalized;
  }

  const ids = normalized.map((p) => p.id);

  let rows = [];
  try {
    rows = await many(
      admin.from('users').select('id, score, rank_title').in('id', ids),
      'Could not load player ratings'
    );
  } catch {
    rows = [];
  }

  const byId = new Map(rows.map((row) => [String(row.id), row]));
  return normalized.map((player) => {
    const row = byId.get(String(player.id));
    if (!row) return player;
    const ratingScore = Number(row.score) || 0;
    return {
      ...player,
      rank: compactRank(ratingScore, row.rank_title)
    };
  });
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
      const players = await withoutBanned(
        await applyRatingRanks(
          (data.players || []).slice(0, MAX_PLAYERS).map(ladderEntry),
          selected
        )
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

async function userPosition(userId) {
  const idNum = Number(userId);
  if (!Number.isInteger(idNum) || idNum <= 0) return null;

  const key = String(idNum);
  const cached = POS_CACHE.get(key);
  if (cached && Date.now() - cached.at < POS_CACHE_TTL) {
    return cached.rank;
  }

  const cachedGlobal = LADDER_CACHE.get('global');
  if (cachedGlobal && Date.now() - cachedGlobal.at < LADDER_CACHE_TTL) {
    const hit = cachedGlobal.players.find((p) => String(p.id) === key);
    if (hit?.globalRank) {
      POS_CACHE.set(key, { rank: Number(hit.globalRank), at: Date.now() });
      return Number(hit.globalRank);
    }
  }

  if (POS_PROMISES.has(key)) return POS_PROMISES.get(key);

  const promise = (async () => {
    try {
      const rank = await rpc(
        'get_user_leaderboard_rank',
        { p_user_id: idNum },
        'Could not resolve player rank'
      );
      const value = Number.isInteger(Number(rank)) && Number(rank) > 0 ? Number(rank) : null;
      if (POS_CACHE.size >= 1000) {
        const oldest = POS_CACHE.keys().next().value;
        if (oldest !== undefined) POS_CACHE.delete(oldest);
      }
      POS_CACHE.set(key, { rank: value, at: Date.now() });
      return value;
    } catch {
      return null;
    } finally {
      POS_PROMISES.delete(key);
    }
  })();
  POS_PROMISES.set(key, promise);
  return promise;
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
  const players = await withoutBanned(
    await applyRatingRanks(
      (data.players || []).slice(0, MAX_PLAYERS).map(ladderEntry),
      selected
    )
  );
  if (selected !== 'friends') {
    LADDER_CACHE.set(selected, { players, at: Date.now() });
  }
  const myRank = data.myRank ?? null;
  if (selected === 'global' && user?.id) {
    POS_CACHE.set(String(user.id), { rank: myRank ? Number(myRank) : null, at: Date.now() });
  }
  const myEntry =
    user && (selected === 'weekly' || selected === 'monthly')
      ? players.find((player) => String(player.id) === String(user.id))
      : null;
  return {
    type: selected,
    players,
    myRank,
    myUser: user ? ladderSelf(myEntry ? { ...data.myUser, period_score: myEntry.score } : data.myUser) : null
  };
}

function invalidateCache(userIds = null) {
  LADDER_CACHE.clear();
  LADDER_PROMISES.clear();
  if (Array.isArray(userIds) && userIds.length) {
    userIds.forEach((id) => {
      POS_CACHE.delete(String(id));
      POS_PROMISES.delete(String(id));
    });
  } else {
    POS_CACHE.clear();
    POS_PROMISES.clear();
  }
}

module.exports = { get, topPlayers, userPosition, invalidateCache, MAX_PLAYERS };
