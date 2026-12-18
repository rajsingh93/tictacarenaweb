'use strict';

/**
 * Platform operations service.
 *
 * Everything here works on real signals:
 *  - Domain and TLS checks make a live HTTP(S) request and read the peer
 *    certificate. Private and loopback addresses are blocked (SSRF guard).
 *  - Integration checks read configuration state without exposing secret values
 *    and probe services where a safe read-only endpoint exists.
 *  - Alert rules are evaluated against live metrics collected from the server,
 *    the database and the monitoring tables.
 *  - Incidents and configuration backups are stored in the database and every
 *    operator action is written to the audit trail.
 */

const dns = require('dns').promises;
const net = require('net');
const http = require('http');
const https = require('https');
const os = require('os');
const crypto = require('crypto');
const { admin } = require('../utils/db');
const { ApiError } = require('../utils/ApiError');
const env = require('../config/env');
const metrics = require('../utils/metrics');
const { cleanText, cleanMultiline } = require('../utils/sanitize');
const { toId, listParams, searchTerm } = require('../utils/adminQuery');
const audit = require('./audit.service');

const MONITOR_UA = 'TicTacArena-Monitor/1.0 (+https://tictacarena.in)';
const CHECK_TIMEOUT_MS = 9000;
const MAX_EVAL_ROWS = 300;
const BACKUP_TABLES = [
  'app_settings',
  'feature_flags',
  'achievements',
  'notification_templates',
  'cms_pages',
  'cms_redirects',
  'platform_alert_rules'
];
const OPERATION_COUNT_TABLES = [
  'users',
  'matches',
  'coin_transactions',
  'tournaments',
  'topup_orders',
  'support_tickets',
  'platform_incidents',
  'platform_backups'
];
const OPERATION_ALERT_TRIGGER = {
  api_error_rate_pct: 'open_errors',
  open_errors: 'open_errors',
  failed_jobs: 'failed_jobs',
  open_disputes: 'open_disputes',
  open_reports: 'open_reports',
  open_tickets: 'open_tickets',
  pending_topups: 'pending_topups',
  down_domains: 'down_domains',
  ssl_days_left: 'ssl_days_left',
  memory_percent: 'memory_percent',
  cpu_percent: 'cpu_percent',
  db_latency_ms: 'db_latency_ms',
  online_users: 'online_users',
  backup_age_hours: 'backup_age_hours'
};

const METRIC_CATALOG = Object.freeze({
  api_error_rate_pct: {
    label: 'API error rate',
    unit: '%',
    description: 'Share of API requests that returned a 4xx or 5xx status since the server started.',
    suggested: { comparator: 'gt', threshold: 5, severity: 'critical' }
  },
  db_latency_ms: {
    label: 'Database probe latency',
    unit: 'ms',
    description: 'Round-trip time of a small read query to the database.',
    suggested: { comparator: 'gt', threshold: 400, severity: 'warning' }
  },
  open_errors: {
    label: 'Unresolved server errors',
    unit: '',
    description: 'Error log entries that are not marked as resolved.',
    suggested: { comparator: 'gte', threshold: 10, severity: 'warning' }
  },
  failed_jobs: {
    label: 'Failed scheduled jobs',
    unit: '',
    description: 'Scheduled jobs whose last run failed.',
    suggested: { comparator: 'gte', threshold: 3, severity: 'warning' }
  },
  open_disputes: {
    label: 'Open match disputes',
    unit: '',
    description: 'Disputes waiting for a ruling.',
    suggested: { comparator: 'gte', threshold: 10, severity: 'warning' }
  },
  open_reports: {
    label: 'Open community reports',
    unit: '',
    description: 'Content reports that are open or under review.',
    suggested: { comparator: 'gte', threshold: 10, severity: 'warning' }
  },
  open_tickets: {
    label: 'Open support tickets',
    unit: '',
    description: 'Support tickets that are open or in progress.',
    suggested: { comparator: 'gte', threshold: 15, severity: 'warning' }
  },
  pending_topups: {
    label: 'Pending top-ups',
    unit: '',
    description: 'Top-up orders waiting for completion.',
    suggested: { comparator: 'gte', threshold: 10, severity: 'warning' }
  },
  down_domains: {
    label: 'Monitored domains down',
    unit: '',
    description: 'Active monitored endpoints whose latest check failed.',
    suggested: { comparator: 'gte', threshold: 1, severity: 'critical' }
  },
  ssl_days_left: {
    label: 'Nearest TLS expiry',
    unit: 'days',
    description: 'Days until the soonest TLS certificate on a monitored HTTPS endpoint expires.',
    suggested: { comparator: 'lte', threshold: 14, severity: 'warning' }
  },
  memory_percent: {
    label: 'Server memory in use',
    unit: '%',
    description: 'Share of host memory currently in use by the backend process host.',
    suggested: { comparator: 'gte', threshold: 90, severity: 'critical' }
  },
  cpu_percent: {
    label: 'Server CPU load',
    unit: '%',
    description: 'Average CPU utilisation across all host cores.',
    suggested: { comparator: 'gt', threshold: 85, severity: 'warning' }
  },
  online_users: {
    label: 'Players online',
    unit: '',
    description: 'Players with an active realtime connection.',
    suggested: { comparator: 'lt', threshold: 1, severity: 'info' }
  },
  backup_age_hours: {
    label: 'Hours since last configuration backup',
    unit: 'h',
    description: 'Age of the newest completed configuration backup.',
    suggested: { comparator: 'gt', threshold: 48, severity: 'warning' }
  }
});

const INTEGRATIONS = [
  {
    key: 'database',
    name: 'Supabase database',
    category: 'data',
    description: 'Primary Postgres database used by gameplay, economy and administration.',
    env: ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY']
  },
  {
    key: 'auth',
    name: 'Supabase Auth & email delivery',
    category: 'identity',
    description: 'Account authentication. Verification and password recovery emails are sent by Supabase Auth.',
    env: ['SUPABASE_URL', 'SUPABASE_ANON_PUBLIC_KEY']
  },
  {
    key: 'realtime',
    name: 'Realtime game socket',
    category: 'game',
    description: 'In-process Socket.IO server for live boards, presence and matchmaking.',
    env: []
  },
  {
    key: 'cloudinary',
    name: 'Cloudinary media',
    category: 'media',
    description: 'Image storage for avatars, shop artwork and uploaded media.',
    env: ['CLOUDINARY_CLOUD_NAME', 'CLOUDINARY_API_KEY', 'CLOUDINARY_API_SECRET']
  },
  {
    key: 'payments',
    name: 'Top-up payment webhook',
    category: 'payments',
    description: 'Signed webhook that confirms coin top-up orders.',
    env: ['TOPUP_WEBHOOK_SECRET']
  },
  {
    key: 'push',
    name: 'Push notifications (Firebase)',
    category: 'messaging',
    description: 'Optional push delivery. Without credentials, campaigns stay in the in-app feed and mailbox.',
    env: ['FIREBASE_PROJECT_ID', 'FIREBASE_SERVICE_ACCOUNT', 'FCM_SERVER_KEY']
  },
  {
    key: 'admin_2fa',
    name: 'Administrator two-factor authentication',
    category: 'security',
    description: 'TOTP engine that protects administrator accounts with authenticator codes.',
    env: ['JWT_SECRET']
  }
];

const SEVERITIES = new Set(['info', 'warning', 'critical']);
const EVENT_STATUSES = new Set(['open', 'acknowledged', 'resolved']);
const INCIDENT_SEVERITIES = new Set(['low', 'medium', 'high', 'critical']);
const INCIDENT_STATUSES = new Set(['investigating', 'identified', 'monitoring', 'resolved']);
const COMPARATORS = new Set(['gt', 'gte', 'lt', 'lte']);
const BACKUP_SCOPES = new Set(['config', 'operations']);

let lastEvaluation = { at: 0, values: null, result: null };
let monitoring = false;

/* ------------------------------------------------------------------ */
/* Database helpers                                                    */
/* ------------------------------------------------------------------ */

function mapDbError(error, message) {
  const text = String(error?.message || '');
  if (/platform_|schema cache|could not find the table|does not exist/i.test(text)) {
    return new ApiError(
      503,
      'PLATFORM_MIGRATION_REQUIRED',
      'The platform operations schema is not installed. Apply migration 026_platform_operations.sql.'
    );
  }
  if (/duplicate key|23505/i.test(text)) {
    return ApiError.conflict('DUPLICATE_RECORD', 'That record already exists');
  }
  return new ApiError(502, 'DATABASE_ERROR', message || 'Could not complete the request');
}

async function db(query, message) {
  const { data, error } = await query;
  if (error) throw mapDbError(error, message);
  return data;
}

async function dbCount(query, fallback = 0) {
  try {
    const { count, error } = await query;
    if (error) return fallback;
    return Number(count) || 0;
  } catch (_) {
    return fallback;
  }
}

function actorId(actor) {
  const id = Number(actor?.id);
  return Number.isInteger(id) && id > 0 ? id : null;
}

function actorName(actor) {
  return cleanText(actor?.username, 60) || 'system';
}

/* ------------------------------------------------------------------ */
/* Network helpers                                                     */
/* ------------------------------------------------------------------ */

function isPrivateAddress(address) {
  if (!address) return true;
  const ip = String(address).trim().toLowerCase();
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
    return false;
  }
  if (net.isIPv6(ip)) {
    if (ip === '::' || ip === '::1') return true;
    if (ip.startsWith('fc') || ip.startsWith('fd') || ip.startsWith('fe80') || ip.startsWith('ff')) return true;
    const mapped = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPrivateAddress(mapped[1]);
    return false;
  }
  return true;
}

function assertSafeHostname(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/\.$/, '');
  if (!host) throw ApiError.badRequest('INVALID_HOST', 'Enter a valid domain name');
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.localhost')) {
    throw ApiError.badRequest('INVALID_HOST', 'Local and internal host names cannot be monitored');
  }
  if (net.isIP(host)) {
    if (isPrivateAddress(host)) {
      throw ApiError.badRequest('INVALID_HOST', 'Private and loopback IP addresses cannot be monitored');
    }
    return;
  }
  if (!/^[a-z0-9.-]+$/.test(host) || host.length > 253 || !host.includes('.')) {
    throw ApiError.badRequest('INVALID_HOST', 'Enter a valid public domain name');
  }
}

async function resolvePublicHost(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/\.$/, '');
  const records = await dns.lookup(host, { all: true, verbatim: true });
  if (!records.length) throw new Error(`No DNS records for ${host}`);
  if (records.some((record) => isPrivateAddress(record.address))) {
    const error = new Error('Host resolves to a private network address');
    error.code = 'EBLOCKED';
    throw error;
  }
  return records;
}

function safeLookup(hostname, options, callback) {
  dns
    .lookup(hostname, { all: true, verbatim: true })
    .then((records) => {
      if (!records.length || records.some((record) => isPrivateAddress(record.address))) {
        const error = new Error('Host resolves to a private network address');
        error.code = 'EBLOCKED';
        callback(error);
        return;
      }
      if (options && options.all) callback(null, records);
      else callback(null, records[0].address, records[0].family);
    })
    .catch((error) => callback(error));
}

function normalizeUrlInput(input = {}) {
  const raw = String(input.url || input.host || '').trim();
  if (!raw) throw ApiError.badRequest('INVALID_URL', 'Enter a domain or URL');
  if (!/^https?:\/\//i.test(raw)) return `https://${raw.replace(/^\/+/, '')}/`;
  return raw;
}

function parseTargetUrl(input = {}) {
  const normalized = normalizeUrlInput(input);
  let parsed;
  try {
    parsed = new URL(normalized);
  } catch (_) {
    throw ApiError.badRequest('INVALID_URL', 'Enter a valid domain or URL');
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw ApiError.badRequest('INVALID_URL', 'Only http and https endpoints can be monitored');
  }
  if (parsed.username || parsed.password) {
    throw ApiError.badRequest('INVALID_URL', 'Remove credentials from the URL');
  }
  assertSafeHostname(parsed.hostname);
  const host = parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;
  if (host.length > 200) throw ApiError.badRequest('INVALID_URL', 'The host name is too long');
  const cleanPath = parsed.pathname && parsed.pathname !== '/' ? parsed.pathname.slice(0, 180) : '/';
  return {
    host: host.toLowerCase(),
    url: `${parsed.protocol}//${parsed.host}${cleanPath}`,
    protocol: parsed.protocol
  };
}

function round1(value) {
  return Math.round(Number(value || 0) * 10) / 10;
}

function fetchJson(url, { headers = {}, timeoutMs = 8000 } = {}) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(url);
    } catch (_) {
      reject(new Error('Invalid URL'));
      return;
    }
    if (!['http:', 'https:'].includes(parsed.protocol)) {
      reject(new Error('Unsupported protocol'));
      return;
    }
    const lib = parsed.protocol === 'https:' ? https : http;
    const request = lib.request(
      parsed,
      {
        method: 'GET',
        timeout: timeoutMs,
        lookup: safeLookup,
        headers: { accept: 'application/json', 'user-agent': MONITOR_UA, ...headers }
      },
      (response) => {
        const chunks = [];
        let size = 0;
        response.on('data', (chunk) => {
          size += chunk.length;
          if (size > 262144) {
            request.destroy(new Error('Response too large'));
            return;
          }
          chunks.push(chunk);
        });
        response.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch (_) {}
          resolve({ statusCode: response.statusCode || 0, json, text });
        });
      }
    );
    request.on('timeout', () => request.destroy(new Error('Request timed out')));
    request.on('error', reject);
    request.end();
  });
}

function probeEndpoint(url) {
  return new Promise((resolve) => {
    let parsed;
    try {
      parsed = new URL(url);
    } catch (_) {
      resolve({ status: 'down', statusCode: null, latencyMs: 0, tls: null, error: 'Invalid URL' });
      return;
    }
    const started = process.hrtime.bigint();
    const lib = parsed.protocol === 'https:' ? https : http;
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const elapsed = () => Math.round(Number(process.hrtime.bigint() - started) / 1e6);

    let request;
    try {
      request = lib.request(
        parsed,
        {
          method: 'GET',
          timeout: CHECK_TIMEOUT_MS,
          lookup: safeLookup,
          headers: { 'user-agent': MONITOR_UA, accept: '*/*', connection: 'close' }
        },
        (response) => {
          const latencyMs = elapsed();
          const statusCode = response.statusCode || 0;
          const headers = response.headers || {};
          let tls = null;
          try {
            const socket = response.socket;
            const cert = socket && typeof socket.getPeerCertificate === 'function' ? socket.getPeerCertificate() : null;
            if (cert && cert.valid_to) {
              const expires = new Date(cert.valid_to);
              const daysLeft = Math.floor((expires.getTime() - Date.now()) / 86400000);
              const issuer = (cert.issuer && (cert.issuer.O || cert.issuer.CN)) || '';
              tls = {
                expiresAt: expires.toISOString(),
                daysLeft,
                issuer: String(issuer).slice(0, 120) || null,
                authorized: socket.authorized !== false
              };
            }
          } catch (_) {}

          let status = 'up';
          let warning = '';
          if (statusCode >= 500) {
            status = 'down';
            warning = `HTTP ${statusCode}`;
          } else if (statusCode >= 400) {
            status = 'degraded';
            warning = `HTTP ${statusCode}`;
          } else if (parsed.protocol === 'http:') {
            status = 'degraded';
            warning = 'Not served over HTTPS';
          }
          if (tls) {
            if (tls.authorized === false) {
              status = status === 'down' ? 'down' : 'degraded';
              warning = warning || 'TLS certificate is not trusted';
            }
            if (tls.daysLeft < 0) {
              status = 'down';
              warning = 'TLS certificate has expired';
            } else if (tls.daysLeft <= 14 && status === 'up') {
              status = 'degraded';
              warning = `TLS certificate expires in ${tls.daysLeft} days`;
            }
          }
          if (latencyMs > 3000 && status === 'up') {
            status = 'degraded';
            warning = 'Slow response';
          }
          response.resume();
          finish({
            status,
            statusCode,
            latencyMs,
            tls,
            error: warning || null,
            securityHeaders: {
              hsts: Boolean(headers['strict-transport-security']),
              csp: Boolean(headers['content-security-policy']),
              xFrameOptions: Boolean(headers['x-frame-options']),
              xContentTypeOptions: Boolean(headers['x-content-type-options'])
            }
          });
        }
      );
    } catch (error) {
      finish({ status: 'down', statusCode: null, latencyMs: elapsed(), tls: null, error: String(error.message || 'Connection failed').slice(0, 200) });
      return;
    }
    request.on('timeout', () => request.destroy(new Error('Request timed out')));
    request.on('error', (error) =>
      finish({
        status: 'down',
        statusCode: null,
        latencyMs: elapsed(),
        tls: null,
        error: String(error.message || 'Connection failed').slice(0, 200)
      })
    );
    request.end();
  });
}

/* ------------------------------------------------------------------ */
/* Domain monitoring                                                   */
/* ------------------------------------------------------------------ */

function defaultDomainSeeds() {
  const seeds = [];
  try {
    const site = new URL(env.siteUrl);
    seeds.push({
      host: site.host.toLowerCase(),
      url: `${site.protocol}//${site.host}/`,
      label: 'Player website',
      kind: 'frontend'
    });
  } catch (_) {}
  const apiOrigin = (env.corsOrigins || []).find((origin) => {
    try {
      const parsed = new URL(origin);
      if (parsed.protocol !== 'https:') return false;
      if (seeds.some((seed) => seed.host === parsed.host.toLowerCase())) return false;
      return /onrender\.com$/i.test(parsed.hostname);
    } catch (_) {
      return false;
    }
  });
  if (apiOrigin) {
    const parsed = new URL(apiOrigin);
    seeds.push({
      host: parsed.host.toLowerCase(),
      url: `${parsed.protocol}//${parsed.host}/`,
      label: 'Game API',
      kind: 'api'
    });
  }
  return seeds;
}

async function ensureDefaultDomains() {
  const existing = await dbCount(admin.from('platform_domains').select('id', { count: 'exact', head: true }), 0);
  if (existing > 0) return;
  for (const seed of defaultDomainSeeds()) {
    const { error } = await admin.from('platform_domains').insert({ ...seed, source: 'environment' });
    if (error && !/duplicate key|23505/i.test(String(error.message))) {
      console.warn('[platform] default domain seed failed:', error.message);
      return;
    }
  }
}

function summarizeDomains(domains = []) {
  const summary = { total: domains.length, active: 0, up: 0, degraded: 0, down: 0, unknown: 0, sslExpiring: 0 };
  let lastCheckedAt = null;
  domains.forEach((domain) => {
    if (domain.is_active) summary.active += 1;
    const status = domain.last_status || 'unknown';
    if (status in summary) summary[status] += 1;
    else summary.unknown += 1;
    if (domain.is_active && domain.tls_days_left !== null && domain.tls_days_left !== undefined && domain.tls_days_left <= 30) {
      summary.sslExpiring += 1;
    }
    if (domain.last_checked_at && (!lastCheckedAt || domain.last_checked_at > lastCheckedAt)) lastCheckedAt = domain.last_checked_at;
  });
  summary.lastCheckedAt = lastCheckedAt;
  return summary;
}

async function listDomains() {
  await ensureDefaultDomains();
  const domains = await db(
    admin
      .from('platform_domains')
      .select('id, host, url, label, kind, source, is_active, check_interval_minutes, last_status, last_status_code, last_latency_ms, last_error, tls_expires_at, tls_days_left, tls_issuer, last_checked_at, created_at, updated_at')
      .order('created_at', { ascending: true })
      .limit(100),
    'Could not load monitored endpoints'
  );
  let checks = [];
  if (domains.length) {
    checks = await db(
      admin
        .from('platform_domain_checks')
        .select('id, domain_id, status, status_code, latency_ms, tls_days_left, error, checked_at')
        .in('domain_id', domains.map((domain) => domain.id))
        .order('checked_at', { ascending: false })
        .limit(400),
      'Could not load endpoint check history'
    ).catch(() => []);
  }
  const historyByDomain = {};
  checks.forEach((check) => {
    const list = historyByDomain[check.domain_id] || (historyByDomain[check.domain_id] = []);
    if (list.length < 16) list.push(check);
  });
  return {
    domains: domains.map((domain) => ({ ...domain, history: historyByDomain[domain.id] || [] })),
    summary: summarizeDomains(domains),
    checkedAt: new Date().toISOString()
  };
}

async function addDomain(actor, req, input = {}) {
  const target = parseTargetUrl(input);
  try {
    await resolvePublicHost(target.host.split(':')[0]);
  } catch (error) {
    if (error.code === 'EBLOCKED') {
      throw ApiError.badRequest('INVALID_HOST', 'That host resolves to a private network address and cannot be monitored');
    }
    throw ApiError.badRequest('DNS_LOOKUP_FAILED', `Cannot resolve ${target.host}. Check the domain name.`);
  }
  const kind = ['frontend', 'api', 'custom'].includes(input.kind) ? input.kind : 'custom';
  const label = cleanText(input.label, 80) || target.host;
  const interval = Math.min(Math.max(Number(input.check_interval_minutes) || 15, 5), 1440);
  let row;
  try {
    row = await db(
      admin
        .from('platform_domains')
        .insert({
          host: target.host,
          url: target.url,
          label,
          kind,
          source: 'manual',
          is_active: true,
          check_interval_minutes: interval,
          created_by: actorId(actor)
        })
        .select('*')
        .single(),
      'Could not add the monitored endpoint'
    );
  } catch (error) {
    if (error.code === 'DUPLICATE_RECORD') throw ApiError.conflict('DOMAIN_EXISTS', 'That endpoint is already monitored');
    throw error;
  }
  const checked = await checkDomainRow(row).catch(() => row);
  await audit.record(actor, 'platform.domain.create', {
    targetType: 'platform_domain',
    targetId: row.id,
    details: { host: target.host, kind, label },
    req
  });
  return { message: `${target.host} is now monitored`, domain: checked };
}

async function checkDomainRow(domain) {
  const result = await probeEndpoint(domain.url);
  const tls = result.tls || {};
  const checkRow = {
    domain_id: domain.id,
    status: result.status,
    status_code: result.statusCode ?? null,
    latency_ms: result.latencyMs ?? null,
    tls_expires_at: tls.expiresAt || null,
    tls_days_left: tls.daysLeft ?? null,
    tls_issuer: tls.issuer || null,
    error: result.error ? String(result.error).slice(0, 300) : null
  };
  await admin.from('platform_domain_checks').insert(checkRow);
  const updated = await db(
    admin
      .from('platform_domains')
      .update({
        last_status: result.status,
        last_status_code: result.statusCode ?? null,
        last_latency_ms: result.latencyMs ?? null,
        last_error: checkRow.error,
        tls_expires_at: checkRow.tls_expires_at,
        tls_days_left: checkRow.tls_days_left,
        tls_issuer: checkRow.tls_issuer,
        last_checked_at: new Date().toISOString()
      })
      .eq('id', domain.id)
      .select('*')
      .single(),
    'Could not save the endpoint check'
  );
  return updated;
}

async function loadDomain(id) {
  const domainId = toId(id, 'endpoint');
  const row = await db(admin.from('platform_domains').select('*').eq('id', domainId).maybeSingle(), 'Could not load the endpoint');
  if (!row) throw ApiError.notFound('DOMAIN_NOT_FOUND', 'Monitored endpoint not found');
  return row;
}

async function checkDomain(actor, req, id) {
  const domain = await loadDomain(id);
  const updated = await checkDomainRow(domain);
  await audit.record(actor, 'platform.domain.check', {
    targetType: 'platform_domain',
    targetId: domain.id,
    details: { host: domain.host, status: updated.last_status, statusCode: updated.last_status_code },
    req
  });
  return { message: `${domain.host}: ${updated.last_status}`, domain: updated };
}

async function checkAllDomains(actor, req, { skipAudit = false } = {}) {
  await ensureDefaultDomains();
  const domains = await db(
    admin.from('platform_domains').select('*').eq('is_active', true).order('created_at', { ascending: true }).limit(50),
    'Could not load monitored endpoints'
  );
  const checked = [];
  for (let index = 0; index < domains.length; index += 3) {
    const slice = domains.slice(index, index + 3);
    const results = await Promise.all(
      slice.map(async (domain) => {
        try {
          return await checkDomainRow(domain);
        } catch (error) {
          return { ...domain, last_status: 'down', last_error: String(error.message || 'Check failed').slice(0, 300) };
        }
      })
    );
    checked.push(...results);
  }
  await admin
    .from('platform_domain_checks')
    .delete()
    .lt('checked_at', new Date(Date.now() - 30 * 86400000).toISOString())
    .then(() => null)
    .catch(() => null);
  if (!skipAudit && actor) {
    await audit.record(actor, 'platform.domains.check_all', {
      targetType: 'platform_domain',
      targetId: 'all',
      details: { checked: checked.length, down: checked.filter((row) => row.last_status === 'down').length },
      req
    });
  }
  return { checked: checked.length, domains: checked, summary: summarizeDomains(checked) };
}

async function domainChecks(id, query = {}) {
  const domainId = toId(id, 'endpoint');
  const limit = Math.min(Math.max(Number(query.limit) || 30, 1), 100);
  const rows = await db(
    admin
      .from('platform_domain_checks')
      .select('id, domain_id, status, status_code, latency_ms, tls_expires_at, tls_days_left, tls_issuer, error, checked_at')
      .eq('domain_id', domainId)
      .order('checked_at', { ascending: false })
      .limit(limit),
    'Could not load endpoint checks'
  );
  return { checks: rows };
}

async function deleteDomain(actor, req, id) {
  const domain = await loadDomain(id);
  await db(admin.from('platform_domains').delete().eq('id', domain.id).select('id'), 'Could not remove the endpoint');
  await audit.record(actor, 'platform.domain.delete', {
    targetType: 'platform_domain',
    targetId: domain.id,
    details: { host: domain.host },
    req
  });
  return { message: `${domain.host} is no longer monitored` };
}

/* ------------------------------------------------------------------ */
/* Integration monitoring                                              */
/* ------------------------------------------------------------------ */

function envConfigured(names = []) {
  return names.every((name) => Boolean(String(process.env[name] || '').trim()));
}

function integrationPublic(def) {
  const configured = envConfigured(def.env);
  return {
    key: def.key,
    name: def.name,
    category: def.category,
    description: def.description,
    env: def.env,
    configured
  };
}

function formatBytes(value) {
  const n = Number(value) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

async function probeIntegration(def) {
  const started = process.hrtime.bigint();
  const elapsed = () => Math.round(Number(process.hrtime.bigint() - started) / 1e6);

  if (def.key === 'database') {
    const result = await admin.from('app_settings').select('key').limit(1);
    if (result.error) {
      return { status: 'error', latencyMs: elapsed(), summary: `Database query failed: ${String(result.error.message || 'unknown error').slice(0, 140)}`, details: {} };
    }
    return { status: 'ok', latencyMs: elapsed(), summary: 'Database answered a read probe', details: {} };
  }

  if (def.key === 'auth') {
    try {
      const response = await fetchJson(`${env.supabaseUrl.replace(/\/$/, '')}/auth/v1/health`, {
        headers: { apikey: env.supabaseAnonKey }
      });
      if (response.statusCode >= 200 && response.statusCode < 300) {
        return {
          status: 'ok',
          latencyMs: elapsed(),
          summary: 'Auth endpoint reachable; verification and recovery emails are handled by Supabase Auth',
          details: {}
        };
      }
      return { status: 'degraded', latencyMs: elapsed(), summary: `Auth endpoint returned HTTP ${response.statusCode}`, details: {} };
    } catch (error) {
      return { status: 'error', latencyMs: elapsed(), summary: `Auth endpoint unreachable: ${String(error.message || '').slice(0, 140)}`, details: {} };
    }
  }

  if (def.key === 'realtime') {
    try {
      const game = require('../socket/game');
      const presence = require('../socket/presence');
      const state = game.activeState();
      return {
        status: 'ok',
        latencyMs: elapsed(),
        summary: 'Realtime socket layer is running',
        details: {
          onlineUsers: Number(presence.count()) || 0,
          activeGames: Number(state.activeGames) || 0,
          matchmakingQueue: Number(state.matchmakingQueue) || 0,
          openRooms: Number(state.openRooms) || 0
        }
      };
    } catch (error) {
      return { status: 'degraded', latencyMs: elapsed(), summary: `Realtime layer unavailable: ${String(error.message || '').slice(0, 120)}`, details: {} };
    }
  }

  if (def.key === 'cloudinary') {
    if (!envConfigured(def.env)) {
      return { status: 'unconfigured', latencyMs: 0, summary: 'Cloudinary credentials are not set on the server', details: {} };
    }
    try {
      const cloudName = encodeURIComponent(env.cloudinary.cloudName);
      const authorization = `Basic ${Buffer.from(`${env.cloudinary.apiKey}:${env.cloudinary.apiSecret}`).toString('base64')}`;
      const response = await fetchJson(`https://api.cloudinary.com/v1_1/${cloudName}/usage`, { headers: { authorization } });
      if (response.statusCode === 200 && response.json) {
        const usage = response.json;
        const details = {
          plan: usage.plan || null,
          creditsUsed: usage.credits?.usage ?? null,
          creditsLimit: usage.credits?.limit ?? null,
          storageBytes: usage.storage?.usage ?? null,
          transformations: usage.transformations?.usage ?? null,
          requests: usage.requests ?? null,
          bandwidthBytes: usage.bandwidth?.usage ?? null
        };
        return {
          status: 'ok',
          latencyMs: elapsed(),
          summary: `${formatBytes(details.storageBytes)} stored · ${details.transformations ?? 0} transformations`,
          details
        };
      }
      if ([401, 403].includes(response.statusCode)) {
        return { status: 'error', latencyMs: elapsed(), summary: 'Cloudinary rejected the configured credentials', details: {} };
      }
      return { status: 'degraded', latencyMs: elapsed(), summary: `Cloudinary returned HTTP ${response.statusCode}`, details: {} };
    } catch (error) {
      return { status: 'error', latencyMs: elapsed(), summary: `Cloudinary unreachable: ${String(error.message || '').slice(0, 140)}`, details: {} };
    }
  }

  if (def.key === 'payments') {
    if (!envConfigured(def.env)) {
      return {
        status: 'unconfigured',
        latencyMs: 0,
        summary: 'TOPUP_WEBHOOK_SECRET is not set; top-up webhook verification is disabled',
        details: { sandbox: Boolean(env.topupSandbox) }
      };
    }
    return {
      status: env.isProduction && env.topupSandbox ? 'error' : 'ok',
      latencyMs: 0,
      summary: env.topupSandbox ? 'Webhook secret set, sandbox top-ups enabled' : 'Webhook secret configured; live top-up verification is active',
      details: { sandbox: Boolean(env.topupSandbox) }
    };
  }

  if (def.key === 'push') {
    const configured = envConfigured(def.env);
    return {
      status: configured ? 'ok' : 'unconfigured',
      latencyMs: 0,
      summary: configured ? 'Firebase push credentials are configured' : 'Push is not configured; campaigns stay in the in-app feed and mailbox',
      details: {}
    };
  }

  if (def.key === 'admin_2fa') {
    try {
      const totp = require('../utils/totp');
      const available = typeof totp.verify === 'function' || typeof totp.generateSecret === 'function';
      return {
        status: available ? 'ok' : 'degraded',
        latencyMs: 0,
        summary: available ? 'TOTP engine ready; enforcement is configured per administrator' : 'TOTP module is missing required functions',
        details: {}
      };
    } catch (error) {
      return { status: 'error', latencyMs: 0, summary: `TOTP engine unavailable: ${String(error.message || '').slice(0, 120)}`, details: {} };
    }
  }

  return { status: 'unconfigured', latencyMs: 0, summary: 'No probe is defined for this integration', details: {} };
}

async function runIntegrationChecks({ actor = null, req = null, skipAudit = false } = {}) {
  const results = [];
  for (const def of INTEGRATIONS) {
    let result;
    try {
      result = await probeIntegration(def);
    } catch (error) {
      result = { status: 'error', latencyMs: 0, summary: String(error.message || 'Probe failed').slice(0, 200), details: {} };
    }
    const row = {
      integration_key: def.key,
      status: result.status,
      latency_ms: result.latencyMs ?? null,
      summary: result.summary ? String(result.summary).slice(0, 300) : null,
      details: result.details && typeof result.details === 'object' ? result.details : {}
    };
    try {
      await admin.from('platform_integration_checks').insert(row);
    } catch (error) {
      console.warn('[platform] integration check write failed:', error.message);
    }
    results.push({ ...integrationPublic(def), ...row, checked_at: new Date().toISOString() });
  }

  await admin
    .from('platform_integration_checks')
    .delete()
    .lt('checked_at', new Date(Date.now() - 30 * 86400000).toISOString())
    .then(() => null)
    .catch(() => null);

  if (actor && !skipAudit) {
    await audit.record(actor, 'platform.integrations.check', {
      targetType: 'platform_integration',
      targetId: 'all',
      details: { checked: results.length, failing: results.filter((row) => ['error', 'degraded'].includes(row.status)).length },
      req
    });
  }
  return results;
}

function summarizeIntegrations(integrations = []) {
  const summary = { total: integrations.length, ok: 0, degraded: 0, error: 0, unconfigured: 0, never: 0, needsAttention: 0 };
  integrations.forEach((item) => {
    const status = item.status || 'never';
    if (status in summary) summary[status] += 1;
    else summary.never += 1;
    if (['degraded', 'error'].includes(status)) summary.needsAttention += 1;
  });
  return summary;
}

async function listIntegrations() {
  const history = await db(
    admin
      .from('platform_integration_checks')
      .select('id, integration_key, status, latency_ms, summary, details, checked_at')
      .order('checked_at', { ascending: false })
      .limit(120),
    'Could not load integration checks'
  );
  const latestByKey = new Map();
  history.forEach((row) => {
    if (!latestByKey.has(row.integration_key)) latestByKey.set(row.integration_key, row);
  });
  const integrations = INTEGRATIONS.map((def) => {
    const base = integrationPublic(def);
    const latest = latestByKey.get(def.key);
    return {
      ...base,
      status: latest?.status || 'never',
      latency_ms: latest?.latency_ms ?? null,
      summary: latest?.summary || (base.configured ? 'Not checked yet' : 'Not configured'),
      details: latest?.details || {},
      checked_at: latest?.checked_at || null
    };
  });
  return {
    integrations,
    history: history.slice(0, 30).map((row) => ({
      id: row.id,
      integration_key: row.integration_key,
      status: row.status,
      latency_ms: row.latency_ms,
      summary: row.summary,
      checked_at: row.checked_at
    })),
    summary: summarizeIntegrations(integrations),
    checkedAt: new Date().toISOString()
  };
}

/* ------------------------------------------------------------------ */
/* Metrics and alert rules                                             */
/* ------------------------------------------------------------------ */

function hostCpuPercent() {
  const cpus = os.cpus() || [];
  if (!cpus.length) return 0;
  const total = cpus.reduce((sum, core) => {
    const times = Object.values(core.times || {}).reduce((acc, value) => acc + value, 0);
    if (!times) return sum;
    return sum + ((times - core.times.idle) / times) * 100;
  }, 0);
  return round1(total / cpus.length);
}

function hostMemoryPercent() {
  const total = os.totalmem();
  if (!total) return 0;
  return round1(((total - os.freemem()) / total) * 100);
}

async function collectMetrics() {
  const started = process.hrtime.bigint();
  const dbReachable = await admin
    .from('app_settings')
    .select('key')
    .limit(1)
    .then((result) => !result.error)
    .catch(() => false);
  const dbLatencyMs = round1(Number(process.hrtime.bigint() - started) / 1e6);

  const snapshot = metrics.snapshot();
  const routeCount = (snapshot.routes || []).reduce((sum, route) => sum + Number(route.count || 0), 0);
  const routeErrors = (snapshot.routes || []).reduce((sum, route) => sum + Number(route.errors || 0), 0);

  let onlineUsers = 0;
  try {
    const presence = require('../socket/presence');
    onlineUsers = Number(presence.count()) || 0;
  } catch (_) {}

  const [openErrors, failedJobs, openDisputes, openReports, openTickets, pendingTopups, downDomains, sslRow, backupRow] = await Promise.all([
    dbCount(admin.from('error_logs').select('id', { count: 'exact', head: true }).eq('resolved', false)),
    dbCount(admin.from('scheduled_jobs').select('id', { count: 'exact', head: true }).eq('status', 'failed')),
    dbCount(admin.from('match_disputes').select('id', { count: 'exact', head: true }).in('status', ['open', 'reviewing'])),
    dbCount(admin.from('content_reports').select('id', { count: 'exact', head: true }).in('status', ['open', 'reviewing'])),
    dbCount(admin.from('support_tickets').select('id', { count: 'exact', head: true }).in('status', ['open', 'in_progress'])),
    dbCount(admin.from('topup_orders').select('id', { count: 'exact', head: true }).eq('status', 'pending')),
    dbCount(admin.from('platform_domains').select('id', { count: 'exact', head: true }).eq('is_active', true).eq('last_status', 'down')),
    db(admin.from('platform_domains').select('tls_days_left').eq('is_active', true).not('tls_days_left', 'is', null).order('tls_days_left', { ascending: true }).limit(1).maybeSingle(), 'ssl').catch(() => null),
    db(admin.from('platform_backups').select('created_at').eq('status', 'completed').order('created_at', { ascending: false }).limit(1).maybeSingle(), 'backup').catch(() => null)
  ]);

  const backupAgeHours = backupRow?.created_at
    ? round1((Date.now() - new Date(backupRow.created_at).getTime()) / 3600000)
    : null;

  return {
    api_error_rate_pct: routeCount ? Math.round((routeErrors / routeCount) * 10000) / 100 : 0,
    db_latency_ms: dbLatencyMs,
    db_reachable: dbReachable,
    open_errors: openErrors,
    failed_jobs: failedJobs,
    open_disputes: openDisputes,
    open_reports: openReports,
    open_tickets: openTickets,
    pending_topups: pendingTopups,
    down_domains: downDomains,
    ssl_days_left: sslRow?.tls_days_left ?? null,
    memory_percent: hostMemoryPercent(),
    cpu_percent: hostCpuPercent(),
    online_users: onlineUsers,
    backup_age_hours: backupAgeHours,
    collectedAt: new Date().toISOString()
  };
}

function compareValue(value, comparator, threshold) {
  if (value === null || value === undefined || value === '') return false;
  const left = Number(value);
  const right = Number(threshold);
  if (!Number.isFinite(left) || !Number.isFinite(right)) return false;
  if (comparator === 'gte') return left >= right;
  if (comparator === 'lt') return left < right;
  if (comparator === 'lte') return left <= right;
  return left > right;
}

function describeComparator(comparator) {
  return { gt: '>', gte: '>=', lt: '<', lte: '<=' }[comparator] || comparator;
}

async function evaluateAlerts({ actor = null, req = null, skipAudit = false } = {}) {
  const rules = await db(
    admin.from('platform_alert_rules').select('*').eq('enabled', true).order('created_at', { ascending: true }).limit(200),
    'Could not load alert rules'
  );
  const values = await collectMetrics();
  const activeEvents = await db(
    admin
      .from('platform_alert_events')
      .select('id, rule_id, rule_name, status, triggered_at')
      .in('status', ['open', 'acknowledged'])
      .order('triggered_at', { ascending: false })
      .limit(MAX_EVAL_ROWS),
    'Could not load open alerts'
  ).catch(() => []);

  const activeByRule = new Map();
  activeEvents.forEach((event) => {
    if (!event.rule_id) return;
    const list = activeByRule.get(event.rule_id) || [];
    list.push(event);
    activeByRule.set(event.rule_id, list);
  });

  const triggered = [];
  const autoResolved = [];
  let evaluated = 0;

  for (const rule of rules) {
    const value = values[rule.metric];
    if (value === undefined || value === null) continue;
    evaluated += 1;
    const breached = compareValue(value, rule.comparator, rule.threshold);
    const open = activeByRule.get(rule.id) || [];
    const catalog = METRIC_CATALOG[rule.metric];
    const unit = catalog?.unit || '';
    const label = catalog?.label || rule.metric;

    if (breached) {
      if (open.length) continue;
      const cooldownMs = Math.max(0, Number(rule.cooldown_minutes) || 0) * 60000;
      if (rule.last_triggered_at && Date.now() - new Date(rule.last_triggered_at).getTime() < cooldownMs) continue;
      const message = `${rule.name}: ${label} is ${value}${unit} (threshold ${describeComparator(rule.comparator)} ${rule.threshold}${unit})`;
      const inserted = await db(
        admin
          .from('platform_alert_events')
          .insert({
            rule_id: rule.id,
            rule_name: rule.name,
            metric: rule.metric,
            value,
            threshold: rule.threshold,
            comparator: rule.comparator,
            severity: rule.severity,
            status: 'open',
            message: message.slice(0, 300),
            details: { description: rule.description || '', collectedAt: values.collectedAt }
          })
          .select('*')
          .single(),
        'Could not record the alert'
      );
      await admin.from('platform_alert_rules').update({ last_triggered_at: new Date().toISOString() }).eq('id', rule.id);
      triggered.push(inserted);
    } else if (open.length) {
      // One statement for the whole batch instead of one UPDATE per event.
      const ids = open.map((event) => event.id);
      await admin
        .from('platform_alert_events')
        .update({
          status: 'resolved',
          resolved_at: new Date().toISOString(),
          resolution_note: 'Auto-resolved: metric is back within the threshold'
        })
        .in('id', ids)
        .then(() => null);
      autoResolved.push(...ids);
    }
  }

  const result = {
    evaluated,
    triggered: triggered.length,
    autoResolved: autoResolved.length,
    triggeredEvents: triggered,
    values,
    evaluatedAt: new Date().toISOString()
  };
  lastEvaluation = { at: Date.now(), values, result };
  if (actor && !skipAudit) {
    await audit.record(actor, 'platform.alerts.evaluate', {
      targetType: 'platform_alert',
      targetId: 'rules',
      details: { evaluated, triggered: triggered.length, autoResolved: autoResolved.length },
      req
    });
  }
  return result;
}

async function maybeEvaluate() {
  if (Date.now() - lastEvaluation.at < 60_000) return null;
  lastEvaluation.at = Date.now();
  try {
    return await evaluateAlerts({ skipAudit: true });
  } catch (error) {
    lastEvaluation.at = 0;
    console.warn('[platform] alert evaluation skipped:', error.message);
    return null;
  }
}

async function listAlerts(query = {}) {
  await maybeEvaluate();
  const [rules, eventRows] = await Promise.all([
    db(
      admin.from('platform_alert_rules').select('*').order('enabled', { ascending: false }).order('created_at', { ascending: true }).limit(200),
      'Could not load alert rules'
    ),
    db(
      admin
        .from('platform_alert_events')
        .select('id, rule_id, rule_name, metric, value, threshold, comparator, severity, status, message, details, triggered_at, acknowledged_at, resolved_at, resolution_note, acknowledged_by, resolved_by')
        .order('triggered_at', { ascending: false })
        .limit(150),
      'Could not load alert events'
    )
  ]);

  const status = String(query.status || 'all');
  const severity = String(query.severity || 'all');
  let events = eventRows;
  if (status !== 'all') events = events.filter((event) => event.status === status);
  if (severity !== 'all') events = events.filter((event) => event.severity === severity);

  const summary = {
    rules: rules.length,
    enabledRules: rules.filter((rule) => rule.enabled).length,
    open: eventRows.filter((event) => event.status === 'open').length,
    acknowledged: eventRows.filter((event) => event.status === 'acknowledged').length,
    resolved24h: eventRows.filter((event) => event.status === 'resolved' && event.resolved_at && Date.now() - new Date(event.resolved_at).getTime() < 86400000).length,
    criticalOpen: eventRows.filter((event) => event.status !== 'resolved' && event.severity === 'critical').length
  };

  return {
    rules,
    events,
    summary,
    metrics: lastEvaluation.values || (await collectMetrics().catch(() => null)),
    catalog: METRIC_CATALOG,
    evaluatedAt: lastEvaluation.result?.evaluatedAt || null,
    generatedAt: new Date().toISOString()
  };
}

async function saveAlertRule(actor, req, input = {}) {
  const id = input.id ? toId(input.id, 'rule') : null;
  const metric = String(input.metric || '').trim();
  if (!METRIC_CATALOG[metric]) throw ApiError.badRequest('INVALID_METRIC', 'Choose a supported metric');
  const comparator = COMPARATORS.has(input.comparator) ? input.comparator : 'gt';
  const threshold = Number(input.threshold);
  if (!Number.isFinite(threshold)) throw ApiError.badRequest('INVALID_THRESHOLD', 'Enter a numeric threshold');
  const name = cleanText(input.name, 100);
  if (name.length < 3) throw ApiError.badRequest('INVALID_NAME', 'Give the rule a name of at least 3 characters');
  const description = cleanText(input.description, 300);
  const severity = SEVERITIES.has(input.severity) ? input.severity : 'warning';
  const cooldown = Math.min(Math.max(Number(input.cooldown_minutes), 0) || 0, 10080);
  const enabled = input.enabled !== false;

  const payload = {
    name,
    description,
    metric,
    comparator,
    threshold,
    severity,
    cooldown_minutes: cooldown,
    enabled
  };
  let row;
  if (id) {
    row = await db(admin.from('platform_alert_rules').update(payload).eq('id', id).select('*').maybeSingle(), 'Could not save the alert rule');
    if (!row) throw ApiError.notFound('RULE_NOT_FOUND', 'Alert rule not found');
  } else {
    row = await db(
      admin.from('platform_alert_rules').insert({ ...payload, created_by: actorId(actor) }).select('*').single(),
      'Could not create the alert rule'
    );
  }
  await audit.record(actor, id ? 'platform.alert_rule.update' : 'platform.alert_rule.create', {
    targetType: 'platform_alert_rule',
    targetId: row.id,
    details: { name, metric, comparator, threshold, severity, enabled },
    req
  });
  return { message: id ? 'Alert rule updated' : 'Alert rule created', rule: row };
}

async function deleteAlertRule(actor, req, id) {
  const ruleId = toId(id, 'rule');
  const row = await db(admin.from('platform_alert_rules').delete().eq('id', ruleId).select('id, name').maybeSingle(), 'Could not delete the alert rule');
  if (!row) throw ApiError.notFound('RULE_NOT_FOUND', 'Alert rule not found');
  await audit.record(actor, 'platform.alert_rule.delete', {
    targetType: 'platform_alert_rule',
    targetId: ruleId,
    details: { name: row.name },
    req
  });
  return { message: 'Alert rule deleted' };
}

async function updateAlertEvent(actor, req, id, input = {}) {
  const eventId = toId(id, 'alert');
  const status = String(input.status || '');
  if (!EVENT_STATUSES.has(status)) throw ApiError.badRequest('INVALID_STATUS', 'Choose open, acknowledged or resolved');
  const note = cleanText(input.note, 500);
  const now = new Date().toISOString();
  const patch = { status };
  if (status === 'acknowledged') {
    patch.acknowledged_by = actorId(actor);
    patch.acknowledged_at = now;
  }
  if (status === 'resolved') {
    patch.resolved_by = actorId(actor);
    patch.resolved_at = now;
    patch.resolution_note = note || 'Resolved by an administrator';
    if (!patch.acknowledged_at) {
      patch.acknowledged_by = actorId(actor);
      patch.acknowledged_at = now;
    }
  }
  if (status === 'open') {
    patch.resolved_by = null;
    patch.resolved_at = null;
    patch.resolution_note = note || null;
    patch.acknowledged_by = null;
    patch.acknowledged_at = null;
  }
  const row = await db(
    admin.from('platform_alert_events').update(patch).eq('id', eventId).select('*').maybeSingle(),
    'Could not update the alert'
  );
  if (!row) throw ApiError.notFound('ALERT_NOT_FOUND', 'Alert event not found');
  await audit.record(actor, 'platform.alert_event.update', {
    targetType: 'platform_alert_event',
    targetId: eventId,
    details: { status, rule: row.rule_name, note: note || undefined },
    req
  });
  return { message: `Alert marked ${status}`, event: row };
}

/* ------------------------------------------------------------------ */
/* Incidents                                                           */
/* ------------------------------------------------------------------ */

async function listIncidents(query = {}) {
  const params = listParams(query, 20);
  const status = String(query.status || 'all');
  const severity = String(query.severity || 'all');
  const term = searchTerm(query.q, 80);
  const activeOnly = query.active === 'true' || query.active === '1';

  let base = admin
    .from('platform_incidents')
    .select('id, title, summary, severity, status, component, started_at, resolved_at, created_by_name, created_at, updated_at', { count: 'exact' });
  if (activeOnly) base = base.neq('status', 'resolved');
  if (INCIDENT_STATUSES.has(status)) base = base.eq('status', status);
  if (INCIDENT_SEVERITIES.has(severity)) base = base.eq('severity', severity);
  if (term) base = base.or(`title.ilike.%${term}%,component.ilike.%${term}%,summary.ilike.%${term}%`);

  const { data, error, count } = await base.order('started_at', { ascending: false }).range(params.from, params.to);
  if (error) throw mapDbError(error, 'Could not load incidents');

  const [byStatus, bySeverity] = await Promise.all([
    db(admin.from('platform_incidents').select('status').limit(1000), 'Could not load incident summary').catch(() => []),
    db(admin.from('platform_incidents').select('severity').limit(1000), 'Could not load incident summary').catch(() => [])
  ]);
  const counts = { active: 0, investigating: 0, identified: 0, monitoring: 0, resolved: 0 };
  byStatus.forEach((row) => {
    if (row.status in counts) counts[row.status] += 1;
    if (row.status !== 'resolved') counts.active += 1;
  });
  const severityCounts = { low: 0, medium: 0, high: 0, critical: 0 };
  bySeverity.forEach((row) => {
    if (row.status !== 'resolved' && row.severity in severityCounts) severityCounts[row.severity] += 1;
  });

  return {
    rows: data || [],
    total: count || 0,
    page: params.page,
    limit: params.limit,
    pages: Math.max(1, Math.ceil((count || 0) / params.limit)),
    counts,
    activeBySeverity: severityCounts
  };
}

async function loadIncident(id) {
  const incidentId = toId(id, 'incident');
  const row = await db(admin.from('platform_incidents').select('*').eq('id', incidentId).maybeSingle(), 'Could not load the incident');
  if (!row) throw ApiError.notFound('INCIDENT_NOT_FOUND', 'Incident not found');
  return row;
}

async function incidentDetail(id) {
  const incident = await loadIncident(id);
  const updates = await db(
    admin
      .from('platform_incident_updates')
      .select('id, incident_id, status, message, created_by, created_by_name, created_at')
      .eq('incident_id', incident.id)
      .order('created_at', { ascending: false })
      .limit(100),
    'Could not load incident updates'
  );
  return { incident, updates };
}

function incidentPatchFromInput(input = {}) {
  const patch = {};
  if (input.title !== undefined) {
    const title = cleanText(input.title, 140);
    if (title.length < 4) throw ApiError.badRequest('INVALID_TITLE', 'Give the incident a title of at least 4 characters');
    patch.title = title;
  }
  if (input.summary !== undefined) patch.summary = cleanMultiline(input.summary, 2000);
  if (input.severity !== undefined) {
    if (!INCIDENT_SEVERITIES.has(input.severity)) throw ApiError.badRequest('INVALID_SEVERITY', 'Choose low, medium, high or critical');
    patch.severity = input.severity;
  }
  if (input.status !== undefined) {
    if (!INCIDENT_STATUSES.has(input.status)) throw ApiError.badRequest('INVALID_STATUS', 'Choose a valid incident status');
    patch.status = input.status;
    patch.resolved_at = input.status === 'resolved' ? new Date().toISOString() : null;
  }
  if (input.component !== undefined) patch.component = cleanText(input.component, 80) || null;
  if (input.started_at !== undefined && input.started_at !== null && input.started_at !== '') {
    const date = new Date(input.started_at);
    if (Number.isNaN(date.getTime())) throw ApiError.badRequest('INVALID_DATE', 'Enter a valid start time');
    patch.started_at = date.toISOString();
  }
  if (input.postmortem !== undefined) patch.postmortem = cleanMultiline(input.postmortem, 10000) || null;
  return patch;
}

async function saveIncident(actor, req, input = {}) {
  const id = input.id ? toId(input.id, 'incident') : null;
  const patch = incidentPatchFromInput(input);
  if (id) {
    if (!Object.keys(patch).length) throw ApiError.badRequest('NO_CHANGES', 'Nothing to update');
    const row = await db(
      admin.from('platform_incidents').update(patch).eq('id', id).select('*').maybeSingle(),
      'Could not update the incident'
    );
    if (!row) throw ApiError.notFound('INCIDENT_NOT_FOUND', 'Incident not found');
    await audit.record(actor, 'platform.incident.update', {
      targetType: 'platform_incident',
      targetId: id,
      details: { fields: Object.keys(patch), status: row.status, severity: row.severity },
      req
    });
    return { message: 'Incident updated', incident: row };
  }

  const title = patch.title;
  if (!title) throw ApiError.badRequest('INVALID_TITLE', 'Give the incident a title');
  const status = patch.status || 'investigating';
  const created = await db(
    admin
      .from('platform_incidents')
      .insert({
        title,
        summary: patch.summary || '',
        severity: patch.severity || 'medium',
        status,
        component: patch.component || null,
        started_at: patch.started_at || new Date().toISOString(),
        resolved_at: status === 'resolved' ? new Date().toISOString() : null,
        postmortem: patch.postmortem || null,
        created_by: actorId(actor),
        created_by_name: actorName(actor)
      })
      .select('*')
      .single(),
    'Could not open the incident'
  );
  await admin.from('platform_incident_updates').insert({
    incident_id: created.id,
    status,
    message: patch.summary || `Incident opened with severity ${created.severity}.`,
    created_by: actorId(actor),
    created_by_name: actorName(actor)
  });
  await audit.record(actor, 'platform.incident.create', {
    targetType: 'platform_incident',
    targetId: created.id,
    details: { title: created.title, severity: created.severity },
    req
  });
  return { message: 'Incident opened', incident: created };
}

async function addIncidentUpdate(actor, req, id, input = {}) {
  const incident = await loadIncident(id);
  const message = cleanMultiline(input.message, 2000);
  if (message.length < 3) throw ApiError.badRequest('INVALID_MESSAGE', 'Write an update message');
  const status = INCIDENT_STATUSES.has(input.status) ? input.status : incident.status;
  const update = await db(
    admin
      .from('platform_incident_updates')
      .insert({
        incident_id: incident.id,
        status,
        message,
        created_by: actorId(actor),
        created_by_name: actorName(actor)
      })
      .select('*')
      .single(),
    'Could not add the incident update'
  );
  const patch = { status };
  if (status === 'resolved') {
    patch.resolved_at = incident.resolved_at || new Date().toISOString();
    if (input.postmortem !== undefined) patch.postmortem = cleanMultiline(input.postmortem, 10000) || incident.postmortem || null;
  } else if (incident.status === 'resolved') {
    patch.resolved_at = null;
  }
  const updated = await db(
    admin.from('platform_incidents').update(patch).eq('id', incident.id).select('*').single(),
    'Could not update the incident status'
  );
  await audit.record(actor, 'platform.incident.update', {
    targetType: 'platform_incident',
    targetId: incident.id,
    details: { status, message: message.slice(0, 160) },
    req
  });
  return { message: status === 'resolved' ? 'Incident resolved' : 'Incident update posted', incident: updated, update };
}

async function deleteIncident(actor, req, id) {
  const incident = await loadIncident(id);
  await db(admin.from('platform_incidents').delete().eq('id', incident.id).select('id'), 'Could not delete the incident');
  await audit.record(actor, 'platform.incident.delete', {
    targetType: 'platform_incident',
    targetId: incident.id,
    details: { title: incident.title },
    req
  });
  return { message: 'Incident deleted' };
}

/* ------------------------------------------------------------------ */
/* Backups and storage                                                 */
/* ------------------------------------------------------------------ */

function checksumOf(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

async function createBackup(actor, req, input = {}) {
  const scope = BACKUP_SCOPES.has(input.scope) ? input.scope : 'config';
  const label = cleanText(input.label, 100) || `Configuration backup ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC`;
  const note = cleanText(input.note, 300);
  const tables = {};
  const rowCounts = {};

  for (const table of BACKUP_TABLES) {
    const rows = await db(admin.from(table).select('*').limit(5000), `Could not read ${table} for the backup`).catch(() => null);
    if (rows === null) {
      rowCounts[table] = null;
      continue;
    }
    tables[table] = rows;
    rowCounts[table] = rows.length;
  }

  const payload = {
    meta: {
      version: 1,
      scope,
      label,
      createdAt: new Date().toISOString(),
      site: env.siteUrl,
      generator: 'TicTacArena Control Center'
    },
    tables
  };

  if (scope === 'operations') {
    const counts = {};
    for (const table of OPERATION_COUNT_TABLES) {
      counts[table] = await dbCount(admin.from(table).select('id', { count: 'exact', head: true }).limit(1), 0);
    }
    payload.operationCounts = counts;
    payload.snapshots = await db(
      admin.from('system_snapshots').select('id, label, summary, created_at').order('created_at', { ascending: false }).limit(5),
      'Could not read system snapshots'
    ).catch(() => []);
  }

  const serialized = JSON.stringify(payload);
  const sizeBytes = Buffer.byteLength(serialized);
  if (sizeBytes > 4 * 1024 * 1024) {
    throw ApiError.badRequest('BACKUP_TOO_LARGE', 'The configuration exceeded 4 MB. Reduce stored page or template content and try again.');
  }
  const checksum = checksumOf(serialized);
  const row = await db(
    admin
      .from('platform_backups')
      .insert({
        label,
        scope,
        status: 'completed',
        size_bytes: sizeBytes,
        checksum,
        row_counts: rowCounts,
        payload,
        note: note || null,
        created_by: actorId(actor),
        created_by_name: actorName(actor)
      })
      .select('id, label, scope, status, size_bytes, checksum, row_counts, note, created_by_name, created_at')
      .single(),
    'Could not save the backup'
  );
  await audit.record(actor, 'platform.backup.create', {
    targetType: 'platform_backup',
    targetId: row.id,
    details: { label, scope, sizeBytes, checksum: checksum.slice(0, 16) },
    req
  });
  return {
    message: 'Configuration backup created',
    backup: row,
    result: { backupId: row.id, sizeBytes, checksum, rowCounts }
  };
}

async function listBackups(query = {}) {
  const params = listParams(query, 20);
  const scope = String(query.scope || 'all');
  let base = admin
    .from('platform_backups')
    .select('id, label, scope, status, size_bytes, checksum, row_counts, note, created_by_name, created_at', { count: 'exact' });
  if (BACKUP_SCOPES.has(scope)) base = base.eq('scope', scope);
  const { data, error, count } = await base.order('created_at', { ascending: false }).range(params.from, params.to);
  if (error) throw mapDbError(error, 'Could not load backups');

  const [statsRow, dbStats, latestCloudinary, snapshotCount] = await Promise.all([
    admin.from('platform_backups').select('size_bytes').limit(1000).then((result) => result.data || []).catch(() => []),
    require('../utils/db').rpc('get_admin_database_stats', {}, 'stats').catch(() => null),
    admin
      .from('platform_integration_checks')
      .select('status, summary, details, checked_at')
      .eq('integration_key', 'cloudinary')
      .order('checked_at', { ascending: false })
      .limit(1)
      .then((result) => result.data?.[0] || null)
      .catch(() => null),
    dbCount(admin.from('system_snapshots').select('id', { count: 'exact', head: true }), 0)
  ]);

  const totalBytes = statsRow.reduce((sum, row) => sum + (Number(row.size_bytes) || 0), 0);
  return {
    rows: data || [],
    total: count || 0,
    page: params.page,
    limit: params.limit,
    pages: Math.max(1, Math.ceil((count || 0) / params.limit)),
    stats: {
      backupCount: count || 0,
      totalBackupBytes: totalBytes,
      lastBackupAt: data?.[0]?.created_at || null,
      databaseBytes: dbStats?.databaseBytes ?? null,
      databaseTables: Array.isArray(dbStats?.tables) ? dbStats.tables.length : null,
      connections: dbStats?.connections ?? null,
      indexCount: dbStats?.indexCount ?? null,
      systemSnapshots: snapshotCount,
      cloudinary: latestCloudinary
        ? {
            status: latestCloudinary.status,
            summary: latestCloudinary.summary,
            details: latestCloudinary.details || {},
            checkedAt: latestCloudinary.checked_at
          }
        : null
    },
    generatedAt: new Date().toISOString()
  };
}

async function downloadBackup(actor, req, id) {
  const backupId = toId(id, 'backup');
  const row = await db(
    admin.from('platform_backups').select('id, label, scope, status, payload, checksum, created_at').eq('id', backupId).maybeSingle(),
    'Could not load the backup'
  );
  if (!row) throw ApiError.notFound('BACKUP_NOT_FOUND', 'Backup not found');
  if (!row.payload) throw ApiError.notFound('BACKUP_EMPTY', 'This backup has no stored payload');
  const filename = `tictacarena-${row.scope}-backup-${backupId}-${String(row.created_at || '').slice(0, 10)}.json`;
  await audit.record(actor, 'platform.backup.download', {
    targetType: 'platform_backup',
    targetId: backupId,
    details: { label: row.label, scope: row.scope },
    req
  });
  return { filename, content: JSON.stringify(row.payload, null, 2), contentType: 'application/json' };
}

async function verifyBackup(actor, req, id) {
  const backupId = toId(id, 'backup');
  const row = await db(admin.from('platform_backups').select('id, payload, checksum').eq('id', backupId).maybeSingle(), 'Could not load the backup');
  if (!row) throw ApiError.notFound('BACKUP_NOT_FOUND', 'Backup not found');
  const computed = checksumOf(JSON.stringify(row.payload || {}));
  const valid = Boolean(row.checksum) && computed === row.checksum;
  await audit.record(actor, 'platform.backup.verify', {
    targetType: 'platform_backup',
    targetId: backupId,
    details: { valid },
    req
  });
  return { valid, checksum: computed, stored: row.checksum, message: valid ? 'Backup checksum verified' : 'Backup checksum does not match' };
}

async function deleteBackup(actor, req, id) {
  const backupId = toId(id, 'backup');
  const row = await db(admin.from('platform_backups').delete().eq('id', backupId).select('id, label').maybeSingle(), 'Could not delete the backup');
  if (!row) throw ApiError.notFound('BACKUP_NOT_FOUND', 'Backup not found');
  await audit.record(actor, 'platform.backup.delete', {
    targetType: 'platform_backup',
    targetId: backupId,
    details: { label: row.label },
    req
  });
  return { message: 'Backup deleted' };
}

/* ------------------------------------------------------------------ */
/* Summary and combined monitor                                        */
/* ------------------------------------------------------------------ */

function latestIntegrationsFromRows(rows = []) {
  const latestByKey = new Map();
  rows.forEach((row) => {
    if (!latestByKey.has(row.integration_key)) latestByKey.set(row.integration_key, row);
  });
  return INTEGRATIONS.map((def) => {
    const base = integrationPublic(def);
    const latest = latestByKey.get(def.key);
    return {
      ...base,
      status: latest?.status || 'never',
      latency_ms: latest?.latency_ms ?? null,
      summary: latest?.summary || (base.configured ? 'Not checked yet' : 'Not configured'),
      checked_at: latest?.checked_at || null
    };
  });
}

async function summary(options = {}) {
  if (options && options.brief === 'badges') {
    const [alertRows, incidentRows] = await Promise.all([
      db(
        admin.from('platform_alert_events').select('severity, status').in('status', ['open', 'acknowledged']).limit(500),
        'Could not load alert status'
      ).catch(() => []),
      db(
        admin.from('platform_incidents').select('severity').neq('status', 'resolved').limit(200),
        'Could not load incidents'
      ).catch(() => [])
    ]);
    return {
      brief: true,
      alerts: {
        open: alertRows.filter((row) => row.status === 'open').length,
        acknowledged: alertRows.filter((row) => row.status === 'acknowledged').length,
        activeCritical: alertRows.filter((row) => row.severity === 'critical').length
      },
      incidents: {
        active: incidentRows.length,
        critical: incidentRows.filter((row) => ['critical', 'high'].includes(row.severity)).length
      },
      generatedAt: new Date().toISOString()
    };
  }
  await maybeEvaluate();
  const [domains, integrationRows, alertRows, incidentRows, backupRows] = await Promise.all([
    db(
      admin
        .from('platform_domains')
        .select('id, host, url, label, kind, is_active, last_status, last_status_code, last_latency_ms, last_error, tls_expires_at, tls_days_left, tls_issuer, last_checked_at')
        .order('created_at', { ascending: true })
        .limit(50),
      'Could not load monitored endpoints'
    ),
    db(
      admin
        .from('platform_integration_checks')
        .select('integration_key, status, latency_ms, summary, checked_at')
        .order('checked_at', { ascending: false })
        .limit(80),
      'Could not load integration status'
    ).catch(() => []),
    db(
      admin.from('platform_alert_events').select('id, severity, status, triggered_at, resolved_at').order('triggered_at', { ascending: false }).limit(200),
      'Could not load alert status'
    ),
    db(
      admin.from('platform_incidents').select('id, title, severity, status, component, started_at, updated_at').neq('status', 'resolved').order('started_at', { ascending: false }).limit(10),
      'Could not load incidents'
    ),
    db(
      admin.from('platform_backups').select('id, label, scope, size_bytes, created_at').order('created_at', { ascending: false }).limit(1),
      'Could not load backups'
    ).catch(() => [])
  ]);

  const integrations = latestIntegrationsFromRows(integrationRows);
  const domainSummary = summarizeDomains(domains);
  const alerts = {
    open: alertRows.filter((row) => row.status === 'open').length,
    acknowledged: alertRows.filter((row) => row.status === 'acknowledged').length,
    activeCritical: alertRows.filter((row) => row.status !== 'resolved' && row.severity === 'critical').length,
    resolved24h: alertRows.filter((row) => row.status === 'resolved' && row.resolved_at && Date.now() - new Date(row.resolved_at).getTime() < 86400000).length
  };
  const incidents = {
    active: incidentRows.length,
    critical: incidentRows.filter((row) => ['critical', 'high'].includes(row.severity)).length,
    latest: incidentRows.slice(0, 3)
  };
  const backups = {
    lastAt: backupRows[0]?.created_at || null,
    lastLabel: backupRows[0]?.label || null,
    count: backupRows.length
  };

  let systemStatus = 'operational';
  if (domainSummary.down > 0 || incidentRows.some((row) => row.severity === 'critical')) systemStatus = 'outage';
  else if (
    domainSummary.degraded > 0 ||
    alerts.open > 0 ||
    incidentRows.length > 0 ||
    integrations.some((item) => ['error', 'degraded'].includes(item.status))
  ) {
    systemStatus = 'degraded';
  }

  const services = [
    ...domains.map((domain) => ({
      key: `domain:${domain.id}`,
      name: domain.label || domain.host,
      host: domain.host,
      category: domain.kind || 'custom',
      kind: 'domain',
      status: domain.is_active ? domain.last_status || 'unknown' : 'paused',
      detail: domain.last_error || (domain.last_latency_ms !== null && domain.last_latency_ms !== undefined ? `${domain.last_latency_ms} ms` : 'Not checked yet'),
      latencyMs: domain.last_latency_ms,
      sslDaysLeft: domain.tls_days_left,
      checkedAt: domain.last_checked_at
    })),
    ...integrations.map((item) => ({
      key: `integration:${item.key}`,
      name: item.name,
      host: null,
      category: item.category,
      kind: 'integration',
      status: item.status,
      detail: item.summary,
      latencyMs: item.latency_ms,
      sslDaysLeft: null,
      checkedAt: item.checked_at
    }))
  ];

  const includeItems = !(options && options.slim === 'dashboard');
  return {
    systemStatus,
    domains: includeItems ? { summary: domainSummary, items: domains } : { summary: domainSummary },
    integrations: includeItems
      ? { summary: summarizeIntegrations(integrations), items: integrations }
      : { summary: summarizeIntegrations(integrations) },
    alerts,
    incidents,
    backups,
    services,
    generatedAt: new Date().toISOString()
  };
}

async function runMonitor(actor, req, { skipAudit = false } = {}) {
  if (monitoring) return { skipped: true, message: 'A platform monitor run is already in progress' };
  monitoring = true;
  try {
    await ensureDefaultDomains();
    const domains = await checkAllDomains(actor, req, { skipAudit: true });
    const integrationResults = await runIntegrationChecks({ actor, req, skipAudit: true });
    const evaluation = await evaluateAlerts({ actor, req, skipAudit: true });
    lastEvaluation.at = Date.now();
    const result = {
      checkedAt: new Date().toISOString(),
      domains: { checked: domains.checked, summary: domains.summary },
      integrations: { checked: integrationResults.length, summary: summarizeIntegrations(integrationResults) },
      alerts: { evaluated: evaluation.evaluated, triggered: evaluation.triggered, autoResolved: evaluation.autoResolved },
      skipped: false
    };
    if (actor && !skipAudit) {
      await audit.record(actor, 'platform.monitor.run', {
        targetType: 'platform_monitor',
        targetId: 'all',
        details: {
          domainsChecked: domains.checked,
          domainsDown: domains.summary.down,
          integrationsChecked: integrationResults.length,
          alertsTriggered: evaluation.triggered
        },
        req
      });
    }
    return result;
  } finally {
    monitoring = false;
  }
}

/* ------------------------------------------------------------------ */
/* Scheduled job entry points                                          */
/* ------------------------------------------------------------------ */

async function runMonitorJob() {
  return runMonitor(null, null, { skipAudit: true });
}

async function runBackupJob() {
  const result = await createBackup({ id: null, username: 'system' }, null, {
    label: 'Scheduled configuration backup',
    scope: 'config'
  });
  return { backupId: result.backup.id, sizeBytes: result.backup.size_bytes, checksum: result.backup.checksum, rowCounts: result.backup.row_counts };
}

module.exports = {
  METRIC_CATALOG,
  INTEGRATIONS,
  // domains
  listDomains,
  addDomain,
  checkDomain,
  checkAllDomains,
  domainChecks,
  deleteDomain,
  // integrations
  listIntegrations,
  runIntegrationChecks,
  probeEndpoint,
  // alerts
  listAlerts,
  saveAlertRule,
  deleteAlertRule,
  updateAlertEvent,
  evaluateAlerts,
  // incidents
  listIncidents,
  incidentDetail,
  saveIncident,
  addIncidentUpdate,
  deleteIncident,
  // backups
  createBackup,
  listBackups,
  downloadBackup,
  verifyBackup,
  deleteBackup,
  // summary / monitor
  summary,
  runMonitor,
  runMonitorJob,
  runBackupJob,
  // exported for checks
  compareValue,
  isPrivateAddress,
  summarizeDomains
};
