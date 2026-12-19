'use strict';

const { admin, one, many, count, rpc, adminOverview, safeLiveGames } = require('./_shared');

function previousRange(window) {
  const end = new Date(new Date(window.start).getTime() - 1);
  const start = new Date(end.getTime() - (Math.max(1, window.days) - 1) * 86400000);
  return {
    start: start.toISOString(),
    end: end.toISOString(),
    days: window.days,
    label: `${start.toISOString().slice(0, 10)} to ${end.toISOString().slice(0, 10)}`
  };
}

function delta(current, previous) {
  const now = Number(current) || 0;
  const before = Number(previous) || 0;
  return {
    current: now,
    previous: before,
    change: now - before,
    changePct: before ? Math.round(((now - before) / before) * 1000) / 10 : null
  };
}

// DAU/WAU/MAU all read the same column, so one bounded scan of recent
// last_seen values replaces three separate exact counts. Cached briefly
// because the dashboard polls every 60s.
let audienceCache = { value: null, expires: 0 };
let audiencePromise = null;

async function computeAudience() {
  const now = Date.now();
  const since30 = new Date(now - 30 * 86400000).toISOString();
  const [seen, guests, totalUsers, sessionsActive] = await Promise.all([
    many(
      admin.from('users').select('last_seen').eq('is_bot', false).gte('last_seen', since30).limit(20000),
      'Could not load audience activity'
    ).catch(() => []),
    count(admin.from('users').select('id', { count: 'exact', head: true }).eq('is_anonymous', true)).catch(() => 0),
    count(admin.from('users').select('id', { count: 'exact', head: true }).eq('is_bot', false)).catch(() => 0),
    count(
      admin
        .from('admin_sessions')
        .select('id', { count: 'exact', head: true })
        .is('revoked_at', null)
        .gt('expires_at', new Date().toISOString())
    ).catch(() => 0)
  ]);

  const day = now - 86400000;
  const week = now - 7 * 86400000;
  let dau = 0;
  let wau = 0;
  for (const row of seen) {
    const at = row?.last_seen ? new Date(row.last_seen).getTime() : 0;
    if (!at) continue;
    if (at >= day) dau += 1;
    if (at >= week) wau += 1;
  }
  return { dau, wau, mau: seen.length, guests, totalUsers, sessionsActive };
}

async function audienceStats() {
  if (audienceCache.value && audienceCache.expires > Date.now()) return audienceCache.value;
  if (audiencePromise) return audiencePromise;
  audiencePromise = (async () => {
    try {
      const value = await computeAudience();
      audienceCache = { value, expires: Date.now() + 30_000 };
      return value;
    } finally {
      audiencePromise = null;
    }
  })();
  return audiencePromise;
}

async function dashboard(input = {}) {
  // The shell badges and alert dialog only need queue counts, the online
  // count and the newest players. Skip the analytics RPCs for that request.
  if (input.brief === 'badges') {
    const [alerts, onlineInDb, recentUsers] = await Promise.all([
      alertCounts().catch(() => ({})),
      count(admin.from('users').select('id', { count: 'exact', head: true }).eq('is_online', true).eq('is_bot', false)).catch(() => 0),
      many(
        admin
          .from('users')
          .select('id, username, email, created_at')
          .eq('is_bot', false)
          .order('created_at', { ascending: false })
          .limit(4),
        'Could not load recent registrations'
      ).catch(() => [])
    ]);
    return { brief: true, alerts, live: { onlineInDb }, recentUsers, generatedAt: new Date().toISOString() };
  }
  const window = adminOverview.range(input);
  const previous = previousRange(window);
  const [overview, recentUsers, alerts, flags, live, audience, previousData] = await Promise.all([
    adminOverview.overview({ start: window.start, end: window.end }),
    many(
      admin
        .from('users')
        .select('id, username, level, is_verified, created_at')
        .eq('is_bot', false)
        .order('created_at', { ascending: false })
        .limit(10),
      'Could not load recent registrations'
    ).catch(() => []),
    alertCounts().catch(() => ({})),
    many(
      admin.from('feature_flags').select('key').eq('enabled', true).limit(50),
      'Could not load feature flags'
    ).catch(() => []),
    liveState(),
    audienceStats(),
    rpc('get_admin_overview', { p_start: previous.start, p_end: previous.end }, 'Could not load the previous period').catch(() => null)
  ]);

  const summary = overview.summary || {};
  const active = Number(summary.activeUsers) || 0;
  const totalUsers = Number(summary.totalUsers) || 0;
  const previousSummary = previousData?.summary || {};
  const series = overview.series || {};
  const prevSeries = previousData?.series || {};
  const newUsers = series.signups || [];
  const activeUsers = series.activeUsers || [];

  // Split active players into accounts created inside the range (new) and
  // everyone else (returning). Both arrays align with series.labels.
  const daily = {
    labels: series.labels || [],
    newUsers,
    returningUsers: activeUsers.map((value, index) =>
      Math.max(0, (Number(value) || 0) - (Number(newUsers[index]) || 0))
    ),
    matches: series.matches || []
  };

  // Roll the daily series into weeks so the dashboard can switch resolution
  // without a second request.
  const weekly = { labels: [], newUsers: [], returningUsers: [], matches: [] };
  for (let i = 0; i < daily.labels.length; i += 7) {
    const roll = (values) =>
      values.slice(i, i + 7).reduce((sum, value) => sum + (Number(value) || 0), 0);
    weekly.labels.push(daily.labels[i]);
    weekly.newUsers.push(roll(daily.newUsers));
    weekly.returningUsers.push(roll(daily.returningUsers));
    weekly.matches.push(roll(daily.matches));
  }

  const social = {
    labels: series.labels || [],
    messages: series.messages || [],
    signups: newUsers,
    previousSignups: prevSeries.signups || [],
    previousMatches: prevSeries.matches || []
  };
  const guestShare = audience.totalUsers ? Math.round((audience.guests / audience.totalUsers) * 1000) / 10 : 0;

  return {
    ...overview,
    summary: {
      ...summary,
      dau: audience.dau,
      wau: audience.wau,
      mau: audience.mau,
      guests: audience.guests,
      guestShare,
      sessionsActive: audience.sessionsActive,
      retentionRate: totalUsers ? Math.round((active / totalUsers) * 1000) / 10 : 0,
      matchesPerActiveUser: active ? Math.round((Number(summary.matches) || 0) / active * 10) / 10 : 0
    },
    comparison: {
      range: previous,
      users: delta(summary.activeUsers, previousSummary.activeUsers),
      newUsers: delta(summary.newUsers, previousSummary.newUsers),
      matches: delta(summary.matches, previousSummary.matches),
      revenueCents: delta(summary.revenueCents, previousSummary.revenueCents),
      chatMessages: delta(
        Number(summary.chatMessages) + Number(summary.worldMessages),
        Number(previousSummary.chatMessages) + Number(previousSummary.worldMessages)
      )
    },
    economy: overview.economy
      ? {
          circulatingCoins: overview.economy.circulatingCoins,
          totalEarned: overview.economy.totalEarned,
          totalSpent: overview.economy.totalSpent,
          transactionCount: overview.economy.transactionCount,
          revenueCents: overview.economy.revenueCents
        }
      : null,
    seriesByPeriod: { daily, weekly },
    social,
    recentUsers,
    alerts,
    enabledFlags: Array.isArray(flags) ? flags.map((flag) => flag.key) : [],
    live,
    generatedAt: new Date().toISOString()
  };
}

async function analytics(input = {}) {
  const data = await adminOverview.analytics(input);
  const series = data.series || {};
  const labels = Array.isArray(series.labels) ? series.labels : [];
  const bucket = (key, valueKey) => {
    const map = new Map();
    labels.forEach((label, index) => {
      const date = new Date(`${label}T00:00:00Z`);
      if (Number.isNaN(date.getTime())) return;
      const bucketKey = key === 'week'
        ? `${date.getUTCFullYear()}-W${String(Math.ceil(((date - Date.UTC(date.getUTCFullYear(), 0, 1)) / 86400000 + 1) / 7)).padStart(2, '0')}`
        : `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
      map.set(bucketKey, (map.get(bucketKey) || 0) + (Number(series[valueKey]?.[index]) || 0));
    });
    return [...map.entries()].map(([label, value]) => ({ label, value }));
  };

  const summary = data.summary || {};
  const totalUsers = Number(summary.totalUsers) || 0;
  const activeUsers = Number(summary.activeUsers) || 0;
  return {
    ...data,
    weekly: {
      signups: bucket('week', 'signups'),
      matches: bucket('week', 'matches')
    },
    monthly: {
      signups: bucket('month', 'signups'),
      matches: bucket('month', 'matches')
    },
    engagement: {
      activeRate: totalUsers ? Math.round((activeUsers / totalUsers) * 1000) / 10 : 0,
      matchesPerActiveUser: activeUsers ? Math.round((Number(summary.matches) || 0) / activeUsers * 10) / 10 : 0,
      messagesPerActiveUser: activeUsers ? Math.round((Number(summary.chatMessages) + Number(summary.worldMessages)) / activeUsers * 10) / 10 : 0
    }
  };
}

async function liveState() {
  let socketState = { onlineUsers: 0, activeGames: 0, playersInQueue: 0 };
  try {
    const game = require('../../socket/game');
    const state = game.activeState();
    socketState = {
      onlineUsers: Number(state?.onlineUsers) || 0,
      activeGames: Number(state?.activeGames) || 0,
      playersInQueue: Number(state?.matchmakingQueue) || 0
    };
  } catch (_) {

  }
  const [onlineInDb, liveGames] = await Promise.all([
    count(admin.from('users').select('id', { count: 'exact', head: true }).eq('is_online', true).eq('is_bot', false)).catch(() => 0),
    Promise.resolve(safeLiveGames())
  ]);
  return {
    ...socketState,
    onlineInDb,
    liveGames: liveGames.length,
    games: liveGames.slice(0, 8)
  };
}

async function alertCounts() {
  const [tickets, disputes, errors, pendingTopups, failedCampaigns, reports] = await Promise.all([
    count(admin.from('support_tickets').select('id', { count: 'exact', head: true }).in('status', ['open', 'in_progress'])).catch(() => 0),
    count(admin.from('match_disputes').select('id', { count: 'exact', head: true }).in('status', ['open', 'reviewing'])).catch(() => 0),
    count(admin.from('error_logs').select('id', { count: 'exact', head: true }).eq('resolved', false)).catch(() => 0),
    count(admin.from('topup_orders').select('id', { count: 'exact', head: true }).eq('status', 'pending')).catch(() => 0),
    count(admin.from('notification_campaigns').select('id', { count: 'exact', head: true }).eq('status', 'failed')).catch(() => 0),
    count(admin.from('content_reports').select('id', { count: 'exact', head: true }).in('status', ['open', 'reviewing'])).catch(() => 0)
  ]);
  return {
    openTickets: tickets,
    openDisputes: disputes,
    unresolvedErrors: errors,
    pendingTopups,
    failedCampaigns,
    openReports: reports
  };
}

module.exports = {
  dashboard,
  analytics,
  liveState
};
