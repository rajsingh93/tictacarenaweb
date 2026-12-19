'use strict';

const { admin, one, many, rpc } = require('../utils/db');
const settingsService = require('./settings.service');
const audit = require('./audit.service');
const trafficService = require('./traffic.service');

const OVERLAP_WINDOW_MS = 15 * 60 * 1000;
const HISTORY_LIMIT = 10;
const EPHEMERAL_HOURS = 24;
const EPHEMERAL_BATCH = 500;
const EPHEMERAL_MAX_BATCHES = 40;

function iso(value) {
  return value ? new Date(value).toISOString() : null;
}

async function pruneTable(table, column, cutoff, message) {
  let deleted = 0;
  for (let step = 0; step < EPHEMERAL_MAX_BATCHES; step += 1) {
    const rows = await many(
      admin
        .from(table)
        .select('id')
        .lt(column, cutoff)
        .order(column, { ascending: true })
        .order('id', { ascending: true })
        .limit(EPHEMERAL_BATCH),
      message
    );
    if (!rows.length) break;
    const ids = rows.map((row) => row.id);
    const removed = await many(
      admin.from(table).delete().in('id', ids).select('id'),
      message
    );
    deleted += removed.length;
    if (removed.length < EPHEMERAL_BATCH) break;
  }
  return deleted;
}

// Deletes short-lived data (private chat, world chat and expired signup
// reservations) once it is older than 24 hours. Runs every hour from the
// server so the database keeps only the recent conversation window.
async function pruneEphemeral({ hours = EPHEMERAL_HOURS } = {}) {
  const span = Math.min(Math.max(Number(hours) || EPHEMERAL_HOURS, 1), 720);
  const cutoff = new Date(Date.now() - span * 60 * 60 * 1000).toISOString();
  const chatMessages = await pruneTable(
    'chat_messages',
    'created_at',
    cutoff,
    'Could not prune old private messages'
  );
  const worldMessages = await pruneTable(
    'world_chat_messages',
    'created_at',
    cutoff,
    'Could not prune old world chat messages'
  );
  const signupIntents = await pruneTable(
    'signup_intents',
    'expires_at',
    cutoff,
    'Could not prune expired signup reservations'
  );
  return {
    retentionHours: span,
    deleted: { chatMessages, worldMessages, signupIntents },
    deletedTotal: chatMessages + worldMessages + signupIntents
  };
}

async function activeRun() {
  return one(
    admin
      .from('cleanup_runs')
      .select('id, trigger_source, started_at')
      .eq('status', 'running')
      .gte('started_at', new Date(Date.now() - OVERLAP_WINDOW_MS).toISOString())
      .order('started_at', { ascending: false })
      .limit(1)
      .maybeSingle(),
    'Could not check for a running cleanup'
  ).catch(() => null);
}

async function history(limit = HISTORY_LIMIT) {
  const size = Math.min(Math.max(Number(limit) || HISTORY_LIMIT, 1), 25);
  return many(
    admin
      .from('cleanup_runs')
      .select('id, trigger_source, status, actor_id, counts, error, started_at, finished_at, duration_ms')
      .order('started_at', { ascending: false })
      .limit(size),
    'Could not load cleanup history'
  ).catch(() => []);
}

async function run({ actor = null, req = null, triggerSource = 'manual' } = {}) {
  const source = ['scheduled', 'manual', 'startup'].includes(triggerSource) ? triggerSource : 'manual';
  const inFlight = await activeRun();
  if (inFlight) {
    return {
      skipped: true,
      reason: 'ALREADY_RUNNING',
      runId: inFlight.id,
      startedAt: inFlight.started_at
    };
  }

  const policy = await settingsService.retention();
  const startedAt = new Date();
  const started = Date.now();
  const runRow = await one(
    admin
      .from('cleanup_runs')
      .insert({
        trigger_source: source,
        status: 'running',
        actor_id: actor?.id || null,
        started_at: startedAt.toISOString()
      })
      .select('id, started_at')
      .single(),
    'Could not start the cleanup ledger'
  );

  try {
    const result = await rpc(
      'run_retention_cleanup',
      {
        p_admin_login_days: policy.adminLoginDays,
        p_error_days: policy.errorDays,
        p_notification_days: policy.notificationDays,
        p_batch: 1000
      },
      'Could not run the retention cleanup'
    );

    const skipped = Boolean(result?.skipped);
    const counts = { ...(result?.deleted || {}) };
    // Traffic aggregates and raw visitor sessions follow their own retention:
    // sessions 30 days, daily/hourly aggregates 12 months.
    try {
      const trafficCounts = await trafficService.prune();
      if (trafficCounts && !trafficCounts.skipped) {
        for (const [key, value] of Object.entries(trafficCounts)) {
          if (typeof value === 'number') counts[`traffic_${key}`] = value;
        }
      }
    } catch (error) {
      console.warn('[cleanup] traffic prune failed:', error.message);
    }
    try {
      const ephemeral = await pruneEphemeral();
      if (ephemeral.deleted.chatMessages) counts.chatMessages = ephemeral.deleted.chatMessages;
      if (ephemeral.deleted.worldMessages) counts.worldMessages = ephemeral.deleted.worldMessages;
      if (ephemeral.deleted.signupIntents) {
        counts.signupIntents = (Number(counts.signupIntents) || 0) + ephemeral.deleted.signupIntents;
      }
    } catch (error) {
      console.warn('[cleanup] ephemeral prune failed:', error.message);
    }
    const duration = Date.now() - started;
    await admin
      .from('cleanup_runs')
      .update({
        status: skipped ? 'skipped' : 'succeeded',
        counts,
        error: skipped ? String(result?.reason || 'ALREADY_RUNNING').slice(0, 300) : null,
        finished_at: new Date().toISOString(),
        duration_ms: duration
      })
      .eq('id', runRow.id);

    if (actor && !skipped) {
      await audit
        .record(actor, 'system.retention.manual_cleanup', {
          targetType: 'retention',
          targetId: 'manual',
          details: { counts, durationMs: duration },
          req
        })
        .catch(() => null);
    }

    return {
      skipped,
      reason: skipped ? result?.reason || 'ALREADY_RUNNING' : null,
      runId: runRow.id,
      counts,
      deletedTotal: Object.values(counts).reduce((sum, value) => sum + (Number(value) || 0), 0),
      durationMs: duration,
      finishedAt: iso(result?.finishedAt) || new Date().toISOString()
    };
  } catch (error) {
    try {
      await admin
        .from('cleanup_runs')
        .update({
          status: 'failed',
          error: String(error.message || 'Cleanup failed').slice(0, 500),
          finished_at: new Date().toISOString(),
          duration_ms: Date.now() - started
        })
        .eq('id', runRow.id);
    } catch (_) {

    }
    throw error;
  }
}

module.exports = {
  run,
  history,
  activeRun,
  pruneEphemeral,
  HISTORY_LIMIT,
  EPHEMERAL_HOURS
};
