'use strict';

const { admin, count, many } = require('../utils/db');
const { rankTitleForScore, rankDetailsForScore } = require('../utils/rank');

let statsCache = null;
let statsCacheExpiry = 0;
let statsPromise = null;
const STATS_TTL_MS = 60000;

function invalidateCache() {
  statsCache = null;
  statsCacheExpiry = 0;
}

async function publicStats() {
  const now = Date.now();
  if (statsCache && now < statsCacheExpiry) {
    return statsCache;
  }
  if (statsPromise) return statsPromise;
  statsPromise = (async () => {
    try {
      const [players, matches, online, topPlayers] = await Promise.all([
        count(
          admin.from('users').select('id', { count: 'exact', head: true }).eq('is_bot', false).or('is_banned.eq.false,is_banned.is.null'),
          'Could not load player count'
        ),
        count(
          admin.from('matches').select('id', { count: 'exact', head: true }).neq('status', 'voided'),
          'Could not load match count'
        ),
        count(
          admin
            .from('users')
            .select('id', { count: 'exact', head: true })
            .eq('is_bot', false)
            .or('is_banned.eq.false,is_banned.is.null')
            .eq('is_online', true),
          'Could not load online count'
        ),
        many(
          admin
            .from('users')
            .select('id, username, avatar_url, avatar_emoji, rank_title, level, score')
            .eq('is_bot', false)
            .or('is_banned.eq.false,is_banned.is.null')
            .gt('score', 0)
            .order('score', { ascending: false })
            .order('wins', { ascending: false })
            .order('id', { ascending: true })
            .limit(4),
          'Could not load top players'
        )
      ]);

      statsCache = {
        players,
        matches,
        online,
        topPlayers: topPlayers.map((player) => ({
          id: player.id,
          username: player.username,
          avatar_url: player.avatar_url,
          avatar_emoji: player.avatar_emoji,
          level: player.level,
          score: Number(player.score) || 0,
          rank_title: rankTitleForScore(player.score),
          rank: rankDetailsForScore(player.score)
        }))
      };
      statsCacheExpiry = Date.now() + STATS_TTL_MS;
      return statsCache;
    } finally {
      statsPromise = null;
    }
  })();
  return statsPromise;
}

module.exports = { publicStats, invalidateCache };
