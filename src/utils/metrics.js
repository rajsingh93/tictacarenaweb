'use strict';

const MAX_ROUTES = 200;
const MAX_CLIENT_REPORTS = 50;

const routes = new Map();
const db = { count: 0, totalMs: 0, maxMs: 0, slow: 0 };
const clientReports = [];

// Bounded rolling history for the admin health chart. Kept in-process so it
// costs nothing on the database and resets with a deploy.
const MAX_SAMPLES = 60;
const samples = [];

function normalizePath(path) {
  return String(path || '/')
    .split('?')[0]
    .replace(/\/\d+(?=\/|$)/g, '/:id')
    .slice(0, 120);
}

function recordRequest(method, path, status, durationMs) {
  const key = `${method} ${normalizePath(path)}`;
  let entry = routes.get(key);
  if (!entry) {
    if (routes.size >= MAX_ROUTES) {

      const oldest = routes.keys().next().value;
      if (oldest !== undefined) routes.delete(oldest);
    }
    entry = { count: 0, errors: 0, totalMs: 0, maxMs: 0, slow: 0 };
    routes.set(key, entry);
  }
  entry.count += 1;
  entry.totalMs += durationMs;
  if (durationMs > entry.maxMs) entry.maxMs = durationMs;
  if (status >= 400) entry.errors += 1;
  if (durationMs >= 1000) entry.slow += 1;
}

function recordDb(label, durationMs) {
  db.count += 1;
  db.totalMs += durationMs;
  if (durationMs > db.maxMs) db.maxMs = durationMs;
  if (durationMs >= 250) db.slow += 1;

  if (durationMs >= 250) {

    if (!db.slowQueries) db.slowQueries = [];
    if (db.slowQueries.length >= 20) db.slowQueries.shift();
    db.slowQueries.push({ label: String(label || '').slice(0, 80), ms: Math.round(durationMs), at: new Date().toISOString() });
  }
}

function recordClientReport(report) {
  if (!report || typeof report !== 'object') return;
  if (clientReports.length >= MAX_CLIENT_REPORTS) clientReports.shift();
  clientReports.push({
    at: new Date().toISOString(),
    url: String(report.url || '').slice(0, 200),
    referrer: String(report.referrer || '').slice(0, 500),
    keyword: String(report.keyword || '').slice(0, 120),
    userAgent: String(report.userAgent || '').slice(0, 300),
    ip: String(report.ip || '').slice(0, 80),
    metrics: report.metrics || {},
    errors: Array.isArray(report.errors) ? report.errors.slice(0, 10) : [],
    failedRequests: Array.isArray(report.failedRequests) ? report.failedRequests.slice(0, 10) : []
  });
}

function topRoutes(limit = 15) {
  return [...routes.entries()]
    .map(([route, v]) => ({
      route,
      count: v.count,
      errors: v.errors,
      avgMs: v.count ? Math.round(v.totalMs / v.count) : 0,
      maxMs: Math.round(v.maxMs),
      slow: v.slow
    }))
    .sort((a, b) => b.avgMs * b.count - a.avgMs * a.count)
    .slice(0, limit);
}

function snapshot() {
  const mem = process.memoryUsage();
  const cpu = process.cpuUsage();
  let totalRequests = 0;
  let totalErrors = 0;
  for (const entry of routes.values()) {
    totalRequests += entry.count;
    totalErrors += entry.errors;
  }
  return {
    uptimeSeconds: Math.round(process.uptime()),
    memory: {
      rssMB: +(mem.rss / 1048576).toFixed(1),
      heapUsedMB: +(mem.heapUsed / 1048576).toFixed(1),
      heapTotalMB: +(mem.heapTotal / 1048576).toFixed(1),
      externalMB: +(mem.external / 1048576).toFixed(1)
    },
    cpu: {
      userMs: Math.round(cpu.user / 1000),
      systemMs: Math.round(cpu.system / 1000)
    },
    db: {
      count: db.count,
      avgMs: db.count ? Math.round(db.totalMs / db.count) : 0,
      maxMs: Math.round(db.maxMs),
      slow: db.slow,
      slowQueries: db.slowQueries || []
    },
    totalRequests,
    totalErrors,
    routes: topRoutes(),
    clientReports
  };
}

function recordSample({ cpuPercent, memoryPercent, dbLatencyMs, apiLatencyMs }) {
  const last = samples[samples.length - 1];
  const at = Date.now();
  // One sample per minute is enough for a trend line; avoid piling up samples
  // when the dashboard polls faster than that.
  if (last && at - last.at < 55_000) return;
  samples.push({
    at,
    cpuPercent: Math.round((Number(cpuPercent) || 0) * 10) / 10,
    memoryPercent: Math.round((Number(memoryPercent) || 0) * 10) / 10,
    dbLatencyMs: Math.round(Number(dbLatencyMs) || 0),
    apiLatencyMs: Math.round(Number(apiLatencyMs) || 0)
  });
  if (samples.length > MAX_SAMPLES) samples.shift();
}

function series() {
  return samples.map((sample) => ({
    at: new Date(sample.at).toISOString(),
    cpuPercent: sample.cpuPercent,
    memoryPercent: sample.memoryPercent,
    dbLatencyMs: sample.dbLatencyMs,
    apiLatencyMs: sample.apiLatencyMs
  }));
}

module.exports = { recordRequest, recordDb, recordClientReport, recordSample, series, snapshot };