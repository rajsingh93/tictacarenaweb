'use strict';

/**
 * First-party traffic analytics.
 *
 * Visitors are tracked with a random first-party visitor id and a 30-minute
 * session id created by the browser. Events are batched on the client and
 * again on the server, then stored as daily and hourly aggregates. Only one
 * small session row per visit is kept for 30 days; aggregates are kept for
 * 12 months. Real-time counts live in process memory and expire on their own.
 */

const crypto = require('crypto');
const { admin, rpc } = require('../utils/db');
const env = require('../config/env');
const { ApiError } = require('../utils/ApiError');

const DAY_MS = 86400000;
const MINUTE_MS = 60000;
const SESSION_GAP_MS = 30 * MINUTE_MS;
const ACTIVE_WINDOW_MS = 5 * MINUTE_MS;
const FLUSH_INTERVAL_MS = 20_000;
const MAX_EVENTS_PER_REQUEST = 25;
const MAX_BUFFER_SESSIONS = 2500;
const MAX_PATH_LEN = 120;
const MAX_MINUTE_VISITORS = 5000;
const MAX_SEEN_EVENTS = 12000;
const MAX_ACTIVE = 25000;

const REPORT_TTL_MS = 30_000;
const DASHBOARD_TTL_MS = 60_000;

const ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const PRESETS = {
  today: 'Today',
  yesterday: 'Yesterday',
  '7d': 'Last 7 days',
  '30d': 'Last 30 days',
  '90d': 'Last 90 days'
};
const SOURCE_KEYS = ['Direct', 'Google', 'Social', 'Referral'];
const DEVICE_KEYS = ['Mobile', 'Desktop', 'Tablet'];

const state = {
  sessions: new Map(),
  dirtySessions: new Set(),
  active: new Map(),
  minutes: new Map(),
  seenEvents: new Map(),
  timer: null,
  flushing: false
};

const reportCache = new Map();
const reportInflight = new Map();
const dashboardCache = new Map();
let clockSkewWarnedAt = 0;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function isMissingTable(error) {
  const message = String(error?.message || '');
  const code = String(error?.code || '');
  return (
    code === '42P01' ||
    code === 'PGRST202' ||
    code === 'PGRST205' ||
    /does not exist|schema cache|relation .* not found|could not find the function/i.test(message)
  );
}

async function selectRows(query) {
  const { data, error } = await query;
  if (error) {
    const wrapped = new Error(error.message || 'Traffic query failed');
    wrapped.code = error.code;
    wrapped.missing = isMissingTable(error);
    throw wrapped;
  }
  return data || [];
}

function siteHosts(req) {
  const hosts = new Set();
  const add = (value) => {
    try {
      const host = new URL(value).hostname.toLowerCase();
      if (host) hosts.add(host);
    } catch (_) {
      /* ignore malformed origin */
    }
  };
  add(env.siteUrl);
  for (const origin of env.corsOrigins || []) add(origin);
  try {
    add(`${req.protocol}://${req.get('host')}`);
  } catch (_) {
    /* ignore */
  }
  return hosts;
}

function parseUserAgent(raw) {
  const text = String(raw || '');
  const lower = text.toLowerCase();
  const isBot =
    /bot|crawler|spider|crawl|slurp|bingpreview|headless|curl\/|wget\/|python-requests|axios\/|node-fetch|go-http-client|facebookexternalhit|uptime|monitor/.test(
      lower
    );

  let device = 'Desktop';
  if (/ipad|tablet|playbook|silk|android(?!.*mobile)/.test(lower)) device = 'Tablet';
  else if (/mobi|iphone|ipod|android.*mobile|windows phone/.test(lower)) device = 'Mobile';

  let browser = 'Other';
  if (/edg\//.test(lower)) browser = 'Edge';
  else if (/opr\/|opera/.test(lower)) browser = 'Opera';
  else if (/samsungbrowser/.test(lower)) browser = 'Samsung Internet';
  else if (/firefox\/|fxios/.test(lower)) browser = 'Firefox';
  else if (/chrome\/|crios\//.test(lower)) browser = 'Chrome';
  else if (/safari\//.test(lower)) browser = 'Safari';
  else if (/msie|trident/.test(lower)) browser = 'Internet Explorer';

  let os = 'Other';
  if (/windows nt/.test(lower)) os = 'Windows';
  else if (/android/.test(lower)) os = 'Android';
  else if (/iphone|ipad|ipod|ios/.test(lower)) os = 'iOS';
  else if (/cros/.test(lower)) os = 'ChromeOS';
  else if (/mac os x|macintosh/.test(lower)) os = 'macOS';
  else if (/linux/.test(lower)) os = 'Linux';

  return { device, browser, os, isBot };
}

function classifySource(referrer, hosts) {
  if (!referrer) return 'Direct';
  let host = '';
  try {
    host = new URL(referrer).hostname.toLowerCase();
  } catch (_) {
    return 'Direct';
  }
  if (!host) return 'Direct';
  for (const own of hosts) {
    if (host === own || host.endsWith(`.${own}`)) return 'Direct';
  }
  if (/(^|\.)google\.[a-z.]+$/.test(host) || host === 'google.com' || host.endsWith('.google.com')) return 'Google';
  if (
    /(facebook|fb\.com|instagram|twitter|x\.com|t\.co|tiktok|linkedin|reddit|youtube|youtu\.be|snapchat|telegram|whatsapp|discord|pinterest|threads\.net)/i.test(
      host
    )
  ) {
    return 'Social';
  }
  return 'Referral';
}

function sanitizeReferrer(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
    return `${url.origin}${url.pathname}`.slice(0, 255);
  } catch (_) {
    return '';
  }
}

function normalizePath(value) {
  let path = String(value || '/').split('#')[0].split('?')[0].trim();
  if (/^https?:\/\//i.test(path)) {
    try {
      path = new URL(path).pathname;
    } catch (_) {
      path = '/';
    }
  }
  if (!path.startsWith('/')) path = `/${path}`;
  path = path.replace(/\/{2,}/g, '/').toLowerCase();
  if (path.length > 1) path = path.replace(/\/+$/, '');
  return (path.slice(0, MAX_PATH_LEN) || '/');
}

function isIgnoredPath(path) {
  return (
    path === '/admin' ||
    path.startsWith('/admin/') ||
    path.startsWith('/api/') ||
    path.startsWith('/js/') ||
    path.startsWith('/css/') ||
    path.startsWith('/assets/')
  );
}

function toDayString(date) {
  return date.toISOString().slice(0, 10);
}

function utcDayStart(day) {
  return new Date(`${day}T00:00:00.000Z`);
}

function addDays(day, delta) {
  return toDayString(new Date(utcDayStart(day).getTime() + delta * DAY_MS));
}

function dayDiff(a, b) {
  return Math.round((utcDayStart(b).getTime() - utcDayStart(a).getTime()) / DAY_MS);
}

function dayList(startDay, endDay) {
  const count = dayDiff(startDay, endDay);
  const out = [];
  for (let i = 0; i <= count; i += 1) out.push(addDays(startDay, i));
  return out;
}

function parseDay(value) {
  const text = String(value || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return null;
  const date = Date.parse(`${text}T00:00:00.000Z`);
  return Number.isNaN(date) ? null : text;
}

function weekStart(day) {
  const dayOfWeek = utcDayStart(day).getUTCDay();
  return addDays(day, -((dayOfWeek + 6) % 7));
}

function pad2(value) {
  return String(value).padStart(2, '0');
}

function clampTime(value, now) {
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return now;
  if (parsed > now) return now;
  if (parsed < now - 15 * MINUTE_MS) return now - 15 * MINUTE_MS;
  return parsed;
}

function mergeCounts(target, source) {
  if (!source || typeof source !== 'object') return target;
  for (const [key, value] of Object.entries(source)) {
    const amount = Number(value) || 0;
    if (!amount) continue;
    target[key] = (target[key] || 0) + amount;
  }
  return target;
}

function sortedCounts(object) {
  return Object.entries(object || {})
    .map(([label, value]) => ({ label, value: Number(value) || 0 }))
    .filter((entry) => entry.value > 0)
    .sort((a, b) => b.value - a.value);
}

function fillKeys(list, required) {
  const map = new Map(list.map((item) => [item.label, item.value]));
  const known = new Set(required);
  const output = required.map((label) => ({ label, value: map.get(label) || 0 }));
  for (const item of list) {
    if (!known.has(item.label)) output.push(item);
  }
  return output;
}

function summarizeRows(rows) {
  const out = {
    sessions: 0,
    uniqueVisitors: 0,
    newVisitors: 0,
    returningVisitors: 0,
    pageViews: 0,
    durationSeconds: 0,
    pages: {},
    sources: {},
    devices: {},
    browsers: {},
    operatingSystems: {}
  };
  for (const row of rows || []) {
    out.sessions += Number(row.sessions) || 0;
    out.uniqueVisitors += Number(row.unique_visitors) || 0;
    out.newVisitors += Number(row.new_visitors) || 0;
    out.returningVisitors += Number(row.returning_visitors) || 0;
    out.pageViews += Number(row.page_views) || 0;
    out.durationSeconds += Number(row.duration_seconds) || 0;
    mergeCounts(out.pages, row.pages);
    mergeCounts(out.sources, row.sources);
    mergeCounts(out.devices, row.devices);
    mergeCounts(out.browsers, row.browsers);
    mergeCounts(out.operatingSystems, row.operating_systems);
  }
  return out;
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

function buildDailySeries(days, map) {
  return days.map((day) => {
    const row = map.get(day);
    const sessions = Number(row?.sessions) || 0;
    const durationSeconds = Number(row?.duration_seconds) || 0;
    return {
      day,
      visitors: sessions,
      uniqueVisitors: Number(row?.unique_visitors) || 0,
      newVisitors: Number(row?.new_visitors) || 0,
      returningVisitors: Number(row?.returning_visitors) || 0,
      pageViews: Number(row?.page_views) || 0,
      durationSeconds,
      avgSessionDuration: sessions ? Math.round(durationSeconds / sessions) : 0
    };
  });
}

function rollupSeries(daily, keyFn) {
  const buckets = new Map();
  for (const row of daily) {
    const key = keyFn(row.day);
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = {
        label: key,
        visitors: 0,
        uniqueVisitors: 0,
        newVisitors: 0,
        returningVisitors: 0,
        pageViews: 0,
        durationSeconds: 0
      };
      buckets.set(key, bucket);
    }
    bucket.visitors += row.visitors;
    bucket.uniqueVisitors += row.uniqueVisitors;
    bucket.newVisitors += row.newVisitors;
    bucket.returningVisitors += row.returningVisitors;
    bucket.pageViews += row.pageViews;
    bucket.durationSeconds += row.durationSeconds;
  }
  return [...buckets.values()].map((bucket) => ({
    ...bucket,
    avgSessionDuration: bucket.visitors ? Math.round(bucket.durationSeconds / bucket.visitors) : 0
  }));
}

function visitorLabel(id) {
  const text = String(id || '');
  return `Visitor ${text.slice(-4).toUpperCase() || '----'}`;
}

function hourlyTemplate() {
  return Array.from({ length: 24 }, (_, hour) => ({
    hour,
    label: `${pad2(hour)}:00`,
    visitors: 0,
    uniqueVisitors: 0,
    pageViews: 0
  }));
}

// ---------------------------------------------------------------------------
// Range handling
// ---------------------------------------------------------------------------

function resolveRange(query = {}) {
  const today = toDayString(new Date());
  const rawKey = String(query.range || '').toLowerCase();
  const key = rawKey === 'custom' || rawKey in PRESETS ? rawKey : '7d';
  let startDay;
  let endDay;

  if (key === 'custom') {
    startDay = parseDay(query.start);
    endDay = parseDay(query.end);
    if (!startDay || !endDay) {
      throw ApiError.badRequest('INVALID_RANGE', 'Choose a valid start and end date');
    }
    if (endDay > today) endDay = today;
  } else if (key === 'today') {
    startDay = today;
    endDay = today;
  } else if (key === 'yesterday') {
    startDay = addDays(today, -1);
    endDay = startDay;
  } else {
    const span = key === '7d' ? 7 : key === '30d' ? 30 : 90;
    endDay = today;
    startDay = addDays(today, -(span - 1));
  }

  if (startDay > endDay) {
    throw ApiError.badRequest('INVALID_RANGE', 'The end date must be on or after the start date');
  }
  const days = dayDiff(startDay, endDay) + 1;
  if (days > 366) {
    throw ApiError.badRequest('RANGE_TOO_LARGE', 'Choose a date range of one year or less');
  }

  const prevEnd = addDays(startDay, -1);
  const prevStart = addDays(prevEnd, -(days - 1));
  const label = key === 'custom' ? `${startDay} to ${endDay}` : PRESETS[key];

  return {
    key,
    label,
    startDay,
    endDay,
    days,
    start: `${startDay}T00:00:00.000Z`,
    end: `${endDay}T23:59:59.999Z`,
    previous: {
      startDay: prevStart,
      endDay: prevEnd,
      start: `${prevStart}T00:00:00.000Z`,
      end: `${prevEnd}T23:59:59.999Z`
    }
  };
}

// ---------------------------------------------------------------------------
// Real-time memory state
// ---------------------------------------------------------------------------

function pruneRuntime(now = Date.now()) {
  for (const [visitorId, entry] of state.active) {
    if (now - entry.at > ACTIVE_WINDOW_MS) state.active.delete(visitorId);
  }
  const minuteFloor = Math.floor(now / MINUTE_MS) * MINUTE_MS - 90 * MINUTE_MS;
  for (const key of state.minutes.keys()) {
    if (key < minuteFloor) state.minutes.delete(key);
  }
  const eventFloor = now - 10 * MINUTE_MS;
  for (const [key, at] of state.seenEvents) {
    if (at < eventFloor) state.seenEvents.delete(key);
  }
  const idleFloor = now - SESSION_GAP_MS;
  for (const [key, session] of state.sessions) {
    if (!session.dirty && session.touchedAt < idleFloor) state.sessions.delete(key);
  }
  if (state.active.size > MAX_ACTIVE) {
    const sorted = [...state.active.entries()].sort((a, b) => a[1].at - b[1].at);
    for (let i = 0; i < sorted.length - MAX_ACTIVE; i += 1) state.active.delete(sorted[i][0]);
  }
}

function minuteBucket(at) {
  const key = Math.floor(at / MINUTE_MS) * MINUTE_MS;
  let bucket = state.minutes.get(key);
  if (!bucket) {
    bucket = { visitors: new Set(), views: 0 };
    state.minutes.set(key, bucket);
  }
  return bucket;
}

function touchRealtime(visitorId, at, path, sessionId, isPageView) {
  const existing = state.active.get(visitorId);
  if (!existing || at >= existing.at) {
    state.active.set(visitorId, { at, path, sessionId });
  }
  const bucket = minuteBucket(at);
  if (bucket.visitors.size < MAX_MINUTE_VISITORS) bucket.visitors.add(visitorId);
  if (isPageView) bucket.views += 1;
}

function liveSnapshot() {
  const now = Date.now();
  pruneRuntime(now);
  let activeVisitors = 0;
  let visitorsPerMinute = 0;
  for (const entry of state.active.values()) {
    const age = now - entry.at;
    if (age <= ACTIVE_WINDOW_MS) activeVisitors += 1;
    if (age <= MINUTE_MS) visitorsPerMinute += 1;
  }
  const currentMinute = Math.floor(now / MINUTE_MS) * MINUTE_MS;
  const minutes = [];
  for (let i = 29; i >= 0; i -= 1) {
    const key = currentMinute - i * MINUTE_MS;
    const bucket = state.minutes.get(key);
    minutes.push({
      label: new Date(key).toISOString().slice(11, 16),
      visitors: bucket ? bucket.visitors.size : 0,
      pageViews: bucket ? bucket.views : 0
    });
  }
  const current = state.minutes.get(currentMinute);
  return {
    activeVisitors,
    visitorsPerMinute,
    pageViewsPerMinute: current ? current.views : 0,
    minutes,
    generatedAt: new Date(now).toISOString()
  };
}

// ---------------------------------------------------------------------------
// Ingestion
// ---------------------------------------------------------------------------

function newLegacyIds() {
  const token = crypto.randomBytes(12).toString('hex');
  return { visitorId: `vlegacy${token}`.slice(0, 32), sessionId: `slegacy${token}`.slice(0, 32) };
}

function handleEvent(event, ua, userId, hosts, now) {
  if (!event || typeof event !== 'object') return false;
  const type = event.type === 'heartbeat' ? 'heartbeat' : 'pageview';
  const at = clampTime(event.at, now);

  let visitorId = ID_RE.test(String(event.visitorId || '')) ? String(event.visitorId) : '';
  let sessionId = ID_RE.test(String(event.sessionId || '')) ? String(event.sessionId) : '';
  if (!visitorId || !sessionId) {
    if (type !== 'pageview') return false;
    const legacy = newLegacyIds();
    visitorId = visitorId || legacy.visitorId;
    sessionId = sessionId || legacy.sessionId;
  }

  const eventId = ID_RE.test(String(event.id || '')) ? String(event.id) : '';
  if (eventId) {
    if (state.seenEvents.has(eventId)) return false;
    if (state.seenEvents.size >= MAX_SEEN_EVENTS) {
      const oldest = state.seenEvents.keys().next().value;
      if (oldest !== undefined) state.seenEvents.delete(oldest);
    }
    state.seenEvents.set(eventId, now);
  }

  let session = state.sessions.get(sessionId);
  const isFirst = !session;
  const rawPath = normalizePath(event.path || event.url || session?.lastPath || '/');
  if (type === 'pageview' && isIgnoredPath(rawPath)) return false;

  if (!session) {
    if (state.sessions.size >= MAX_BUFFER_SESSIONS) {
      flush().catch(() => {});
      const oldest = [...state.sessions.values()].sort((a, b) => a.touchedAt - b.touchedAt)[0];
      if (oldest && !oldest.dirty) state.sessions.delete(oldest.id);
    }
    session = {
      id: sessionId,
      visitorId,
      userId: userId || null,
      startedAt: at,
      lastSeenAt: at,
      duration: 0,
      pageViews: 0,
      pages: {},
      lastPath: '',
      lastPathAt: 0,
      entryPath: rawPath,
      referrer: isIgnoredPath(rawPath) ? '' : sanitizeReferrer(event.referrer),
      source: 'Direct',
      device: ua.device,
      browser: ua.browser,
      os: ua.os,
      dirty: false,
      newSession: true,
      touchedAt: now,
      rollback: null
    };
    session.source = classifySource(session.referrer, hosts);
    state.sessions.set(sessionId, session);
  }

  const elapsed = Math.min(Math.max(Number(event.elapsed) || 0, 0), 120);
  const path = type === 'pageview' ? rawPath : normalizePath(session.lastPath || rawPath);
  let countedPageView = false;

  if (type === 'pageview') {
    const duplicate = session.lastPath === path && at - session.lastPathAt < 3000;
    if (!duplicate) {
      countedPageView = true;
      if (isFirst) {
        session.startedAt = at;
        session.lastSeenAt = at;
        session.entryPath = path;
        const ref = sanitizeReferrer(event.referrer);
        if (ref) {
          session.referrer = ref;
          session.source = classifySource(ref, hosts);
        }
      }
      session.pages[path] = (session.pages[path] || 0) + 1;
      session.pageViews += 1;
      session.lastPath = path;
      session.lastPathAt = at;
    }
  } else if (!session.lastPath && !isIgnoredPath(path)) {
    session.lastPath = path;
    session.lastPathAt = at;
  }

  session.duration = Math.min(session.duration + elapsed, 86400);
  if (at > session.lastSeenAt) session.lastSeenAt = at;
  if (userId) session.userId = userId;
  session.touchedAt = now;
  session.dirty = true;
  state.dirtySessions.add(sessionId);

  if (!isIgnoredPath(path)) {
    touchRealtime(visitorId, at, path, sessionId, countedPageView);
  }
  return true;
}

function ingest(req, body = {}) {
  const raw = body && typeof body === 'object' ? body : {};
  let events = [];
  if (Array.isArray(raw.events)) {
    events = raw.events.slice(0, MAX_EVENTS_PER_REQUEST);
  } else if (raw.url || raw.path) {
    events = [
      {
        type: 'pageview',
        path: raw.url || raw.path,
        referrer: raw.referrer,
        at: new Date().toISOString()
      }
    ];
  }
  if (!events.length) return 0;

  const headers = req?.headers || {};
  const ua = parseUserAgent(headers['user-agent'] || raw.userAgent || '');
  if (ua.isBot) return 0;
  const userId = req?.user?.id || null;
  const hosts = siteHosts(req);
  const now = Date.now();

  let accepted = 0;
  for (const event of events) {
    if (handleEvent(event, ua, userId, hosts, now)) accepted += 1;
  }
  if (accepted > 0) {
    scheduleFlush();
    if (state.dirtySessions.size >= 80) flush().catch(() => {});
  }
  return accepted;
}

function scheduleFlush() {
  if (state.timer) return;
  state.timer = setInterval(() => {
    pruneRuntime();
    flush().catch(() => {});
  }, FLUSH_INTERVAL_MS);
  state.timer.unref?.();
}

function invalidateCaches() {
  reportCache.clear();
  dashboardCache.clear();
}

async function flush() {
  if (state.flushing || !state.dirtySessions.size) return;
  const items = [];
  const snapshot = [];
  for (const id of [...state.dirtySessions]) {
    const session = state.sessions.get(id);
    state.dirtySessions.delete(id);
    if (!session || !session.dirty) continue;
    const item = {
      sessionId: session.id,
      visitorId: session.visitorId,
      userId: session.userId || '',
      startedAt: new Date(session.startedAt).toISOString(),
      lastSeenAt: new Date(session.lastSeenAt).toISOString(),
      durationSeconds: Math.min(86400, Math.round(session.duration)),
      pageViews: Math.min(10000, session.pageViews),
      pages: { ...session.pages },
      entryPath: session.entryPath,
      lastPath: session.lastPath || session.entryPath || '/',
      referrer: session.referrer || '',
      source: session.source || 'Direct',
      device: session.device,
      browser: session.browser,
      os: session.os
    };
    session.duration = 0;
    session.pageViews = 0;
    session.pages = {};
    session.dirty = false;
    session.rollback = item;
    items.push(item);
    snapshot.push(session);
  }
  if (!items.length) return;

  state.flushing = true;
  try {
    await rpc('traffic_apply_batch', { p_items: items }, 'Could not store traffic analytics');
    for (const session of snapshot) {
      session.newSession = false;
      session.rollback = null;
    }
    invalidateCaches();
  } catch (error) {
    for (const session of snapshot) {
      const item = session.rollback;
      if (!item || state.sessions.get(session.id) !== session) continue;
      session.duration += Number(item.durationSeconds) || 0;
      session.pageViews += Number(item.pageViews) || 0;
      mergeCounts(session.pages, item.pages);
      session.dirty = true;
      state.dirtySessions.add(session.id);
    }
    if (Date.now() - clockSkewWarnedAt > 60_000) {
      clockSkewWarnedAt = Date.now();
      console.warn('[traffic] batch store failed:', error.message);
    }
  } finally {
    state.flushing = false;
  }
}

async function prune() {
  const result = await rpc('traffic_prune', {}, 'Could not clean old traffic data');
  invalidateCaches();
  return result;
}

// ---------------------------------------------------------------------------
// Admin reports
// ---------------------------------------------------------------------------

function emptyDbReport(range) {
  const days = dayList(range.startDay, range.endDay);
  const zeroDaily = days.map((day) => ({
    day,
    visitors: 0,
    uniqueVisitors: 0,
    newVisitors: 0,
    returningVisitors: 0,
    pageViews: 0,
    durationSeconds: 0,
    avgSessionDuration: 0
  }));
  return {
    range: publicRange(range),
    setupRequired: true,
    summary: {
      totalVisitors: 0,
      uniqueVisitors: 0,
      newVisitors: 0,
      returningVisitors: 0,
      pageViews: 0,
      avgSessionDuration: 0,
      totalDurationSeconds: 0,
      pagesPerSession: 0
    },
    comparison: {
      visitors: delta(0, 0),
      uniqueVisitors: delta(0, 0),
      newVisitors: delta(0, 0),
      returningVisitors: delta(0, 0),
      pageViews: delta(0, 0),
      avgSessionDuration: delta(0, 0)
    },
    mostVisitedPages: [],
    trafficSources: fillKeys([], SOURCE_KEYS),
    devices: fillKeys([], DEVICE_KEYS),
    browsers: [],
    operatingSystems: [],
    daily: zeroDaily,
    weekly: [],
    monthly: [],
    recentActivity: [],
    lastVisited: null,
    traffic: {
      hourlyProfile: hourlyTemplate(),
      hourly: hourlyTemplate(),
      peakPeriods: []
    }
  };
}

function publicRange(range) {
  return {
    key: range.key,
    label: range.label,
    startDay: range.startDay,
    endDay: range.endDay,
    days: range.days,
    previous: { startDay: range.previous.startDay, endDay: range.previous.endDay }
  };
}

function profileFromRows(rows) {
  const map = new Map();
  for (const row of rows || []) {
    map.set(Number(row.hour), row);
  }
  return hourlyTemplate().map((entry) => {
    const row = map.get(entry.hour);
    return {
      ...entry,
      visitors: Number(row?.sessions) || 0,
      uniqueVisitors: Number(row?.unique_visitors) || 0,
      pageViews: Number(row?.page_views) || 0
    };
  });
}

async function buildReport(range) {
  const days = dayList(range.startDay, range.endDay);
  let dailyRows;
  let prevRows;
  let sessionRows;
  let endHourRows;
  let hourProfileRows = [];

  try {
    [dailyRows, prevRows, sessionRows, endHourRows] = await Promise.all([
      selectRows(
        admin
          .from('traffic_daily')
          .select(
            'day, sessions, unique_visitors, new_visitors, returning_visitors, page_views, duration_seconds, pages, sources, devices, browsers, operating_systems'
          )
          .gte('day', range.startDay)
          .lte('day', range.endDay)
          .order('day', { ascending: true })
          .limit(370)
      ),
      selectRows(
        admin
          .from('traffic_daily')
          .select('day, sessions, unique_visitors, new_visitors, returning_visitors, page_views, duration_seconds')
          .gte('day', range.previous.startDay)
          .lte('day', range.previous.endDay)
          .limit(370)
      ),
      selectRows(
        admin
          .from('traffic_sessions')
          .select(
            'id, visitor_id, started_at, last_seen_at, duration_seconds, page_views, entry_path, last_path, source, device, browser, os'
          )
          .gte('last_seen_at', range.start)
          .lte('last_seen_at', range.end)
          .order('last_seen_at', { ascending: false })
          .limit(25)
      ),
      selectRows(
        admin
          .from('traffic_hourly')
          .select('bucket, sessions, unique_visitors, page_views')
          .gte('bucket', `${range.endDay}T00:00:00.000Z`)
          .lte('bucket', range.end)
          .order('bucket', { ascending: true })
          .limit(48)
      )
    ]);
  } catch (error) {
    if (error && error.missing) return emptyDbReport(range);
    throw error instanceof ApiError ? error : new ApiError(502, 'DATABASE_ERROR', 'Could not load traffic analytics');
  }

  try {
    const profile = await rpc(
      'traffic_hour_profile',
      { p_start: range.start, p_end: range.end },
      'Could not load hourly traffic'
    );
    if (Array.isArray(profile)) hourProfileRows = profile;
  } catch (error) {
    if (!isMissingTable(error)) console.warn('[traffic] hour profile failed:', error.message);
  }

  const sum = summarizeRows(dailyRows);
  const prevSum = summarizeRows(prevRows);
  const avgSessionDuration = sum.sessions ? Math.round(sum.durationSeconds / sum.sessions) : 0;
  const prevAvg = prevSum.sessions ? Math.round(prevSum.durationSeconds / prevSum.sessions) : 0;

  const daily = buildDailySeries(days, new Map(dailyRows.map((row) => [row.day, row])));
  const weekly = rollupSeries(daily, weekStart);
  const monthly = rollupSeries(daily, (day) => day.slice(0, 7));

  const mostVisitedPages = sortedCounts(sum.pages)
    .slice(0, 10)
    .map((entry) => ({
      path: entry.label,
      views: entry.value,
      share: sum.pageViews ? Math.round((entry.value / sum.pageViews) * 1000) / 10 : 0
    }));

  const hourly = hourlyTemplate().map((entry) => {
    const row = endHourRows.find((item) => new Date(item.bucket).getUTCHours() === entry.hour);
    return {
      ...entry,
      visitors: Number(row?.sessions) || 0,
      uniqueVisitors: Number(row?.unique_visitors) || 0,
      pageViews: Number(row?.page_views) || 0
    };
  });
  const hourlyProfile = profileFromRows(hourProfileRows);
  const peakPeriods = hourlyProfile
    .filter((entry) => entry.visitors > 0 || entry.pageViews > 0)
    .sort((a, b) => b.visitors - a.visitors || b.pageViews - a.pageViews)
    .slice(0, 5);

  const recentActivity = sessionRows.map((row) => ({
    visitor: visitorLabel(row.visitor_id),
    entryPath: row.entry_path || '/',
    lastPath: row.last_path || row.entry_path || '/',
    source: row.source || 'Direct',
    device: row.device || 'Desktop',
    browser: row.browser || 'Other',
    os: row.os || 'Other',
    pageViews: Number(row.page_views) || 0,
    durationSeconds: Number(row.duration_seconds) || 0,
    startedAt: row.started_at,
    lastSeenAt: row.last_seen_at
  }));

  const latest = sessionRows[0] || null;

  return {
    range: publicRange(range),
    setupRequired: false,
    summary: {
      totalVisitors: sum.sessions,
      uniqueVisitors: sum.uniqueVisitors,
      newVisitors: sum.newVisitors,
      returningVisitors: sum.returningVisitors,
      pageViews: sum.pageViews,
      avgSessionDuration,
      totalDurationSeconds: sum.durationSeconds,
      pagesPerSession: sum.sessions ? Math.round((sum.pageViews / sum.sessions) * 10) / 10 : 0
    },
    comparison: {
      visitors: delta(sum.sessions, prevSum.sessions),
      uniqueVisitors: delta(sum.uniqueVisitors, prevSum.uniqueVisitors),
      newVisitors: delta(sum.newVisitors, prevSum.newVisitors),
      returningVisitors: delta(sum.returningVisitors, prevSum.returningVisitors),
      pageViews: delta(sum.pageViews, prevSum.pageViews),
      avgSessionDuration: delta(avgSessionDuration, prevAvg)
    },
    mostVisitedPages,
    trafficSources: fillKeys(sortedCounts(sum.sources), SOURCE_KEYS),
    devices: fillKeys(sortedCounts(sum.devices), DEVICE_KEYS),
    browsers: sortedCounts(sum.browsers).slice(0, 8),
    operatingSystems: sortedCounts(sum.operatingSystems).slice(0, 8),
    daily,
    weekly,
    monthly,
    recentActivity,
    lastVisited: latest
      ? { path: latest.last_path || latest.entry_path || '/', at: latest.last_seen_at }
      : null,
    traffic: { hourlyProfile, hourly, peakPeriods }
  };
}

async function getReport(query = {}) {
  const range = resolveRange(query);
  const key = `${range.startDay}|${range.endDay}`;
  const hit = reportCache.get(key);
  if (hit && hit.expires > Date.now()) return hit.value;
  if (reportInflight.has(key)) return reportInflight.get(key);

  const task = buildReport(range)
    .then((value) => {
      reportCache.set(key, { value, expires: Date.now() + REPORT_TTL_MS });
      if (reportCache.size > 60) reportCache.delete(reportCache.keys().next().value);
      return value;
    })
    .finally(() => reportInflight.delete(key));
  reportInflight.set(key, task);
  return task;
}

async function visitorsReport(query = {}) {
  const report = await getReport(query);
  return { ...report, live: liveSnapshot() };
}

async function trafficReport(query = {}) {
  const report = await getReport(query);
  return { ...report, live: liveSnapshot() };
}

function sum(values) {
  return (values || []).reduce((total, value) => total + (Number(value) || 0), 0);
}

async function dashboard(query = {}) {
  const requested = Number(query.days);
  const days = [1, 7, 30, 90].includes(requested) ? requested : 30;
  const hit = dashboardCache.get(days);
  if (hit && hit.expires > Date.now()) return hit.value;

  const today = toDayString(new Date());
  let value;
  try {
    if (days === 1) {
      const yesterday = addDays(today, -1);
      const [curRows, prevRows, todayRows] = await Promise.all([
        selectRows(
          admin
            .from('traffic_hourly')
            .select('bucket, sessions, unique_visitors, page_views')
            .gte('bucket', `${today}T00:00:00.000Z`)
            .lte('bucket', `${today}T23:59:59.999Z`)
            .limit(48)
        ),
        selectRows(
          admin
            .from('traffic_hourly')
            .select('bucket, sessions, unique_visitors, page_views')
            .gte('bucket', `${yesterday}T00:00:00.000Z`)
            .lte('bucket', `${yesterday}T23:59:59.999Z`)
            .limit(48)
        ),
        selectRows(
          admin
            .from('traffic_daily')
            .select('sessions, unique_visitors, page_views')
            .eq('day', today)
            .limit(1)
        )
      ]);
      const labels = Array.from({ length: 24 }, (_, hour) => `${pad2(hour)}:00`);
      const build = (rows) => {
        const map = new Map(rows.map((row) => [new Date(row.bucket).getUTCHours(), row]));
        return {
          visitors: labels.map((_, hour) => Number(map.get(hour)?.sessions) || 0),
          uniqueVisitors: labels.map((_, hour) => Number(map.get(hour)?.unique_visitors) || 0),
          pageViews: labels.map((_, hour) => Number(map.get(hour)?.page_views) || 0)
        };
      };
      const current = build(curRows);
      const previous = build(prevRows);
      const totals = {
        visitors: Number(todayRows[0]?.sessions) || sum(current.visitors),
        uniqueVisitors: Number(todayRows[0]?.unique_visitors) || sum(current.uniqueVisitors),
        pageViews: Number(todayRows[0]?.page_views) || sum(current.pageViews)
      };
      value = {
        days,
        range: { label: 'Today' },
        labels,
        current,
        previous,
        totals,
        previousTotals: {
          visitors: sum(previous.visitors),
          uniqueVisitors: sum(previous.uniqueVisitors),
          pageViews: sum(previous.pageViews)
        }
      };
    } else {
      const startDay = addDays(today, -(days - 1));
      const prevEnd = addDays(startDay, -1);
      const prevStart = addDays(prevEnd, -(days - 1));
      const [curRows, prevRows] = await Promise.all([
        selectRows(
          admin
            .from('traffic_daily')
            .select('day, sessions, unique_visitors, page_views')
            .gte('day', startDay)
            .lte('day', today)
            .order('day', { ascending: true })
            .limit(120)
        ),
        selectRows(
          admin
            .from('traffic_daily')
            .select('day, sessions, unique_visitors, page_views')
            .gte('day', prevStart)
            .lte('day', prevEnd)
            .order('day', { ascending: true })
            .limit(120)
        )
      ]);
      const labels = dayList(startDay, today);
      const prevLabels = dayList(prevStart, prevEnd);
      const build = (rows) => {
        const map = new Map(rows.map((row) => [row.day, row]));
        return {
          visitors: labels.map((day) => Number(map.get(day)?.sessions) || 0),
          uniqueVisitors: labels.map((day) => Number(map.get(day)?.unique_visitors) || 0),
          pageViews: labels.map((day) => Number(map.get(day)?.page_views) || 0)
        };
      };
      const prevMap = new Map(prevRows.map((row) => [row.day, row]));
      const current = build(curRows);
      const previous = {
        visitors: prevLabels.map((day) => Number(prevMap.get(day)?.sessions) || 0),
        uniqueVisitors: prevLabels.map((day) => Number(prevMap.get(day)?.unique_visitors) || 0),
        pageViews: prevLabels.map((day) => Number(prevMap.get(day)?.page_views) || 0)
      };
      value = {
        days,
        range: { label: `Last ${days} days` },
        labels,
        current,
        previous,
        totals: {
          visitors: sum(current.visitors),
          uniqueVisitors: sum(current.uniqueVisitors),
          pageViews: sum(current.pageViews)
        },
        previousTotals: {
          visitors: sum(previous.visitors),
          uniqueVisitors: sum(previous.uniqueVisitors),
          pageViews: sum(previous.pageViews)
        }
      };
    }
  } catch (error) {
    if (error && error.missing) {
      value = {
        days,
        range: { label: days === 1 ? 'Today' : `Last ${days} days` },
        labels: [],
        current: { visitors: [], uniqueVisitors: [], pageViews: [] },
        previous: { visitors: [], uniqueVisitors: [], pageViews: [] },
        totals: { visitors: 0, uniqueVisitors: 0, pageViews: 0 },
        previousTotals: { visitors: 0, uniqueVisitors: 0, pageViews: 0 },
        setupRequired: true
      };
    } else {
      throw error instanceof ApiError ? error : new ApiError(502, 'DATABASE_ERROR', 'Could not load traffic trend');
    }
  }
  value.generatedAt = new Date().toISOString();
  dashboardCache.set(days, { value, expires: Date.now() + DASHBOARD_TTL_MS });
  if (dashboardCache.size > 8) dashboardCache.delete(dashboardCache.keys().next().value);
  return value;
}

module.exports = {
  ingest,
  flush,
  prune,
  liveSnapshot,
  visitorsReport,
  trafficReport,
  dashboard,
  resolveRange,
  // exported for unit tests
  _internal: { parseUserAgent, classifySource, normalizePath, resolveRange, summarizeRows }
};
