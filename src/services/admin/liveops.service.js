'use strict';

/**
 * Live operations snapshot.
 *
 * One request feeds the monitoring page: presence, matchmaking, live games,
 * scheduled jobs, API latency/error rates, database latency and chat activity.
 * Private chat is reported as metadata only (senders, receivers, timestamps,
 * read state) — never message bodies.
 */

const { admin, count, many, rpc } = require('../../utils/db');
const metrics = require('../../utils/metrics');
const { safeLiveGames } = require('./_shared');

function ago(ms) {
  return new Date(Date.now() - ms).toISOString();
}

async function safeCount(builder) {
  try {
    return await count(builder);
  } catch (_) {
    return 0;
  }
}

function socketState() {
  try {
    const game = require('../../socket/game');
    const presence = require('../../socket/presence');
    const state = game.activeState();
    return {
      available: true,
      onlineUsers: Number(presence.count()) || 0,
      connectedSockets: Number(state.connectedSockets) || Number(presence.count()) || 0,
      playersInQueue: Number(state.matchmakingQueue) || 0,
      activeGames: Number(state.activeGames) || 0,
      openRooms: Number(state.openRooms) || 0
    };
  } catch (_) {
    return { available: false, onlineUsers: 0, connectedSockets: 0, playersInQueue: 0, activeGames: 0, openRooms: 0 };
  }
}

function queueSnapshot() {
  try {
    const game = require('../../socket/game');
    return typeof game.matchmakingSnapshot === 'function' ? game.matchmakingSnapshot() : [];
  } catch (_) {
    return [];
  }
}

// Several administrators can watch the same page; a 5 second server cache keeps
// the polling cost low without hiding new activity for long.
let snapshotCache = { value: null, expires: 0 };

async function liveOperations(req) {
  if (snapshotCache.value && snapshotCache.expires > Date.now()) {
    return { ...snapshotCache.value, cached: true };
  }
  const started = process.hrtime.bigint();
  const window24h = ago(24 * 3600 * 1000);
  const dayStart = new Date();
  dayStart.setUTCHours(0, 0, 0, 0);

  const sockets = socketState();
  const queue = queueSnapshot();

  const [
    online,
    dau,
    wau,
    mau,
    guests,
    newToday,
    activeTournaments,
    upcomingTournaments,
    worldMessages,
    privateMessages,
    unresolvedErrors,
    recentErrors,
    jobsRunning,
    jobsFailed,
    jobsDue,
    failedJobs,
    adminSessions,
    dbProbe,
    today
  ] = await Promise.all([
    safeCount(admin.from('users').select('id', { count: 'exact', head: true }).eq('is_online', true).eq('is_bot', false)),
    safeCount(admin.from('users').select('id', { count: 'exact', head: true }).eq('is_bot', false).gte('last_seen', ago(86400000))),
    safeCount(admin.from('users').select('id', { count: 'exact', head: true }).eq('is_bot', false).gte('last_seen', ago(7 * 86400000))),
    safeCount(admin.from('users').select('id', { count: 'exact', head: true }).eq('is_bot', false).gte('last_seen', ago(30 * 86400000))),
    safeCount(admin.from('users').select('id', { count: 'exact', head: true }).eq('is_anonymous', true)).catch(() => 0),
    safeCount(admin.from('users').select('id', { count: 'exact', head: true }).eq('is_bot', false).gte('created_at', dayStart.toISOString())),
    safeCount(admin.from('tournaments').select('id', { count: 'exact', head: true }).in('status', ['open', 'live'])),
    many(
      admin
        .from('tournaments')
        .select('id, name, status, mode, format, max_players, prize_pool, entry_fee, starts_at')
        .in('status', ['draft', 'open', 'live'])
        .order('starts_at', { ascending: true })
        .limit(6),
      'Could not load active tournaments'
    ).catch(() => []),
    safeCount(admin.from('world_chat_messages').select('id', { count: 'exact', head: true }).gte('created_at', window24h)),
    safeCount(admin.from('chat_messages').select('id', { count: 'exact', head: true }).gte('created_at', window24h)),
    safeCount(admin.from('error_logs').select('id', { count: 'exact', head: true }).eq('resolved', false)),
    many(
      admin
        .from('error_logs')
        .select('id, level, message, route, status, created_at')
        .order('created_at', { ascending: false })
        .limit(6),
      'Could not load recent errors'
    ).catch(() => []),
    safeCount(admin.from('scheduled_jobs').select('id', { count: 'exact', head: true }).eq('status', 'running')),
    safeCount(admin.from('scheduled_jobs').select('id', { count: 'exact', head: true }).eq('status', 'failed')),
    safeCount(
      admin
        .from('scheduled_jobs')
        .select('id', { count: 'exact', head: true })
        .eq('is_active', true)
        .lte('next_run_at', new Date().toISOString())
    ),
    many(
      admin
        .from('scheduled_jobs')
        .select('id, name, type, status, attempts, last_run_at, last_error, next_run_at')
        .eq('status', 'failed')
        .order('last_run_at', { ascending: false })
        .limit(5),
      'Could not load failed jobs'
    ).catch(() => []),
    safeCount(
      admin
        .from('admin_sessions')
        .select('id', { count: 'exact', head: true })
        .is('revoked_at', null)
        .gt('expires_at', new Date().toISOString())
    ),
    admin.from('app_settings').select('key').limit(1).then((result) => !result.error).catch(() => false),
    rpc('get_admin_overview', { p_start: dayStart.toISOString(), p_end: new Date().toISOString() }, 'Could not load today\'s activity').catch(() => null)
  ]);

  // Measure one small query on its own so the number is database latency,
  // not the time of the whole parallel batch above.
  const probeOnly = process.hrtime.bigint();
  await admin.from('app_settings').select('key').limit(1).then((result) => !result.error).catch(() => false);
  const dbLatencyMs = Math.round((Number(process.hrtime.bigint() - probeOnly) / 1e6) * 10) / 10;

  const queueIds = [...new Set(queue.map((entry) => Number(entry.userId)).filter(Boolean))];
  const queueUsers = queueIds.length
    ? await many(
        admin.from('users').select('id, username, avatar_emoji, level, is_online').in('id', queueIds),
        'Could not load queued players'
      ).catch(() => [])
    : [];
  const usersById = new Map(queueUsers.map((user) => [Number(user.id), user]));

  const liveGames = safeLiveGames();

  const [worldChat, privateSample] = await Promise.all([
    many(
      admin
        .from('world_chat_messages')
        .select('id, sender_id, message, created_at')
        .order('created_at', { ascending: false })
        .limit(15),
      'Could not load the world chat feed'
    ).catch(() => []),
    many(
      admin
        .from('chat_messages')
        .select('sender_id, receiver_id, is_read, created_at')
        .gte('created_at', window24h)
        .order('created_at', { ascending: false })
        .limit(1000),
      'Could not load private chat metadata'
    ).catch(() => [])
  ]);

  const chatUserIds = [...new Set(worldChat.map((row) => Number(row.sender_id)).filter(Boolean))];
  const chatUsers = chatUserIds.length
    ? await many(
        admin.from('users').select('id, username, avatar_emoji').in('id', chatUserIds),
        'Could not load chat senders'
      ).catch(() => [])
    : [];
  const chatUsersById = new Map(chatUsers.map((user) => [Number(user.id), user]));

  const pairs = new Set();
  let unread = 0;
  for (const row of privateSample) {
    const a = Number(row.sender_id);
    const b = Number(row.receiver_id);
    if (a && b) pairs.add(a < b ? `${a}:${b}` : `${b}:${a}`);
    if (!row.is_read) unread += 1;
  }

  const snapshot = metrics.snapshot();
  const routes = snapshot.routes.map((route) => ({
    ...route,
    errorRate: route.count ? Math.round((route.errors / route.count) * 1000) / 10 : 0
  }));
  const totalRequests = routes.reduce((sum, route) => sum + route.count, 0);
  const totalErrors = routes.reduce((sum, route) => sum + route.errors, 0);

  let connectedClients = sockets.connectedSockets;
  try {
    const io = req?.app?.get('io');
    if (io?.engine?.clientsCount !== undefined) connectedClients = Number(io.engine.clientsCount) || 0;
  } catch (_) {}

  const result = {
    generatedAt: new Date().toISOString(),
    cached: false,
    tookMs: Math.round(Number(process.hrtime.bigint() - started) / 1e6),
    presence: {
      ...sockets,
      connectedClients,
      onlineInDb: online,
      adminSessions
    },
    audience: {
      dau,
      wau,
      mau,
      guests,
      newToday,
      online
    },
    today: today?.summary || null,
    matches: {
      live: liveGames,
      liveCount: liveGames.length,
      modeMix: today?.modes || {}
    },
    matchmaking: {
      waiting: queue.length,
      players: queue.map((entry) => {
        const user = usersById.get(Number(entry.userId)) || null;
        return {
          position: entry.position,
          userId: Number(entry.userId),
          username: user?.username || `Player ${entry.userId}`,
          avatar_emoji: user?.avatar_emoji || null,
          level: user?.level ?? null,
          waitingSeconds: entry.waitingSeconds,
          joinedAt: entry.joinedAt
        };
      })
    },
    tournaments: {
      active: activeTournaments,
      upcoming: upcomingTournaments
    },
    chat: {
      world24h: worldMessages,
      private24h: privateMessages,
      worldFeed: worldChat.map((row) => ({
        id: row.id,
        senderId: Number(row.sender_id),
        username: chatUsersById.get(Number(row.sender_id))?.username || `Player ${row.sender_id}`,
        avatar_emoji: chatUsersById.get(Number(row.sender_id))?.avatar_emoji || null,
        message: row.message,
        createdAt: row.created_at
      })),
      private: {
        sampledMessages: privateSample.length,
        conversations: pairs.size,
        unreadInSample: unread,
        lastMessageAt: privateSample[0]?.created_at || null,
        note: 'Metadata only. Message bodies are never sent to the console.'
      }
    },
    api: {
      requests: totalRequests,
      errors: totalErrors,
      errorRate: totalRequests ? Math.round((totalErrors / totalRequests) * 1000) / 10 : 0,
      databaseLatencyMs: dbLatencyMs,
      routes: routes.slice(0, 12),
      clientReports: snapshot.clientReports.slice(-3)
    },
    server: {
      uptimeSeconds: snapshot.uptimeSeconds,
      memory: snapshot.memory,
      db: snapshot.db,
      databaseReachable: Boolean(dbProbe)
    },
    jobs: {
      running: jobsRunning,
      failed: jobsFailed,
      due: jobsDue,
      failedList: failedJobs
    },
    errors: {
      unresolved: unresolvedErrors,
      recent: recentErrors
    }
  };
  snapshotCache = { value: result, expires: Date.now() + 5000 };
  return result;
}

module.exports = { liveOperations };
