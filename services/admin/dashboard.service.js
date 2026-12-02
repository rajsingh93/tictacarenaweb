'use strict';

const { admin, one, many, count, adminOverview, safeLiveGames } = require('./_shared');

async function dashboard(input = {}) {
  const window = adminOverview.range(input);
  const [overview, recentUsers, alerts, flags, campaigns, live] = await Promise.all([
    adminOverview.overview(input),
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
    liveState()
  ]);

  const summary = overview.summary || {};
  const active = Number(summary.activeUsers) || 0;
  const totalUsers = Number(summary.totalUsers) || 0;

  return {
    ...overview,
    summary: {
      ...summary,
      retentionRate: totalUsers ? Math.round((active / totalUsers) * 1000) / 10 : 0,
      matchesPerActiveUser: active ? Math.round((Number(summary.matches) || 0) / active * 10) / 10 : 0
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
