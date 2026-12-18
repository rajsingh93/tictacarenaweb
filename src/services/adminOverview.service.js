'use strict';

const { admin, rpc, count, many } = require('../utils/db');
const { ApiError } = require('../utils/ApiError');
const audit = require('./audit.service');
const settingsService = require('./settings.service');

const MAX_RANGE_DAYS = 370;

function parseDate(value, fallback) {
  if (!value) return fallback;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw ApiError.badRequest('INVALID_DATE', 'Enter a valid date');
  return date;
}

function range(input = {}) {
  const end = parseDate(input.end, new Date());
  const days = Math.min(Math.max(Number(input.days) || 30, 1), MAX_RANGE_DAYS);
  const start = parseDate(input.start, new Date(end.getTime() - (days - 1) * 86400000));
  if (end <= start) throw ApiError.badRequest('INVALID_RANGE', 'The end date must be after the start date');
  if (end.getTime() - start.getTime() > MAX_RANGE_DAYS * 86400000) {
    throw ApiError.badRequest('RANGE_TOO_LARGE', 'Choose a date range of one year or less');
  }
  return {
    start: start.toISOString(),
    end: end.toISOString(),
    days: Math.max(1, Math.ceil((end - start) / 86400000)),
    label: `${start.toISOString().slice(0, 10)} to ${end.toISOString().slice(0, 10)}`
  };
}

// The two aggregate RPCs scan users, matches, coin_transactions and topup_orders.
// The dashboard reloads every 60s, so a 30s range-keyed cache removes duplicate
// scans without ever showing data older than one refresh cycle.
const AGGREGATE_TTL_MS = 30_000;
const aggregateCache = new Map();

async function cachedAggregates(window) {
  const key = `${window.start}|${window.end}`;
  const hit = aggregateCache.get(key);
  if (hit && hit.expires > Date.now()) return hit.value;

  const [data, economy] = await Promise.all([
    rpc('get_admin_overview', { p_start: window.start, p_end: window.end }, 'Could not load dashboard analytics'),
    rpc(
      'get_admin_economy_summary',
      { p_start: window.start, p_end: window.end },
      'Could not load economy analytics'
    )
  ]);

  const value = { data, economy };
  aggregateCache.set(key, { value, expires: Date.now() + AGGREGATE_TTL_MS });
  if (aggregateCache.size > 50) {
    aggregateCache.delete(aggregateCache.keys().next().value);
  }
  return value;
}

async function overview(input = {}, { live = null } = {}) {
  const window = range(input);
  const [aggregates, admins, recentActivity, version] = await Promise.all([
    cachedAggregates(window),
    count(
      admin
        .from('admin_security')
        .select('user_id', { count: 'exact', head: true })
        .eq('is_active', true)
    ).catch(() => 0),
    audit.recent(6).catch(() => []),
    settingsService.version().catch(() => null)
  ]);
  const { data, economy } = aggregates;

  return {
    range: window,
    summary: data?.summary || {},
    series: data?.series || { labels: [], signups: [], matches: [], revenueCents: [], messages: [], activeUsers: [] },
    modes: data?.modes || {},
    topupStatuses: data?.topupStatuses || {},
    economy: economy
      ? {
          circulatingCoins: economy.circulatingCoins,
          totalEarned: economy.totalEarned,
          totalSpent: economy.totalSpent,
          transactionCount: economy.transactionCount,
          revenueCents: economy.revenueCents,
          byType: economy.byType || [],
          topHolders: economy.topHolders || []
        }
      : null,
    live: live || null,
    admins,
    recentActivity,
    version,
    generatedAt: new Date().toISOString()
  };
}

async function analytics(input = {}) {
  const window = range(input);

  const [aggregates, topPlayers] = await Promise.all([
    cachedAggregates(window),
    many(
      admin
        .from('users')
        .select('id, username, avatar_emoji, avatar_url, level, rank_title, score, wins, losses, draws, coins, is_online')
        .eq('is_bot', false)
        .order('score', { ascending: false })
        .limit(10),
      'Could not load top players'
    ).catch(() => [])
  ]);
  const { data, economy } = aggregates;

  const modes = { ranked: 0, friendly: 0, training: 0, ...(data?.modes || {}) };

  return {
    range: window,
    summary: data?.summary || {},
    series: data?.series || {},
    modes,
    topupStatuses: data?.topupStatuses || economy?.topupStatuses || {},
    economy: economy || null,
    topPlayers,
    topupRevenueCents: Number(economy?.revenueCents || data?.summary?.revenueCents || 0),
    generatedAt: new Date().toISOString()
  };
}

module.exports = { range, overview, analytics };
