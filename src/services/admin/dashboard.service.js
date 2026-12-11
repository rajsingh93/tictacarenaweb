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

async function audienceStats() {
  const since = (days) => new Date(Date.now() - days * 86400000).toISOString();
  const [dau, wau, mau, guests, totalUsers, sessionsActive] = await Promise.all([
    count(admin.from('users').select('id', { count: 'exact', head: true }).eq('is_bot', false).gte('last_seen', since(1))).catch(() => 0),
    count(admin.from('users').select('id', { count: 'exact', head: true }).eq('is_bot', false).gte('last_seen', since(7))).catch(() => 0),
    count(admin.from('users').select('id', { count: 'exact', head: true }).eq('is_bot', false).gte('last_seen', since(30))).catch(() => 0),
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
  return { dau, wau, mau, guests, totalUsers, sessionsActive };
}

async function dashboard(input = {}) {
  const window = adminOverview.range(input);
  const previous = previousRange(window);
  const [overview, recentUsers, alerts, flags, campaigns, live, audience, previousData] = await Promise.all([
    adminOverview.overview({ start: window.start, end: window.end }),
    many(
      admin
        .from('users')
        .select('id, username, email, avatar_emoji, avatar_url, level, is_verified, created_at')
        .eq('is_bot', false)
        .order('created_at', { ascending: false })
        .limit(10),
      'Could not load recent registrations'
    ).catch(() => []),
    alertCounts().catch(() => ({})),
    one(
      admin.from('feature_flags').select('key, enabled').eq('enabled', true).limit(50),
      'Could not load feature flags'
    ).catch(() => []),
    one(
      admin
        .from('notification_campaigns')
        .select('id, name, status, scheduled_at, recipient_count')
        .in('status', ['scheduled', 'sending'])
        .order('scheduled_at', { ascending: true })
        .limit(5),
      'Could not load campaigns'
    ).catch(() => []),
    liveState(),
    audienceStats(),
    rpc('get_admin_overview', { p_start: previous.start, p_end: previous.end }, 'Could not load the previous period').catch(() => null)
  ]);

  const summary = overview.summary || {};
  const active = Number(summary.activeUsers) || 0;
  const totalUsers = Number(summary.totalUsers) || 0;
  const previousSummary = previousData?.summary || {};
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
    recentUsers,
    alerts,
    enabledFlags: Array.isArray(flags) ? flags : [],
    campaigns: Array.isArray(campaigns) ? campaigns : [],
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
