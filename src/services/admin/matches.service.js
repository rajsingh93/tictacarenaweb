'use strict';

const { admin, one, many, rpc, count, ApiError, cleanText, cleanMultiline, audit, MATCH_FILTERS, MATCH_MODES, MATCH_COLUMNS, toId, listParams, searchTerm, dateRange, pageResult, notify } = require('./_shared');
const { rankTitleForScore } = require('../../utils/rank');

async function listMatches(query = {}) {
  const params = listParams(query, 30);
  const mode = MATCH_MODES.has(query.mode) ? query.mode : null;
  const status = MATCH_FILTERS.has(query.status) && query.status !== 'all' ? query.status : null;
  const result = ['player1', 'player2', 'draw'].includes(query.result) ? query.result : null;
  const term = searchTerm(query.q);
  const range = dateRange(query);

  let base = admin.from('matches').select(MATCH_COLUMNS, { count: 'exact' });
  if (mode) base = base.eq('mode', mode);
  if (status) base = base.eq('status', status);
  if (result) base = base.eq('result', result);
  if (range.from) base = base.gte('created_at', range.from);
  if (range.to) base = base.lte('created_at', range.to);

  if (term) {
    const players = await many(
      admin.from('users').select('id').ilike('username', `%${term}%`).limit(25),
      'Could not search players'
    );
    const ids = players.map((player) => Number(player.id)).filter(Boolean);
    if (!ids.length) return pageResult([], 0, params);
    base = base.or(`player1_id.in.(${ids.join(',')}),player2_id.in.(${ids.join(',')})`);
  }

  const { data, error, count: total } = await base
    .order('created_at', { ascending: false })
    .order('id', { ascending: false })
    .range(params.from, params.to);
  if (error) throw new ApiError(502, 'DATABASE_ERROR', 'Could not load matches');
  return pageResult((data || []).map(matchRow), total, params);
}

async function matchDetail(id) {
  const matchId = toId(id, 'match');
  const row = await one(
    admin.from('matches').select(`${MATCH_COLUMNS}, board_state, xp_p1, xp_p2, coins_p1, coins_p2, score_p1, score_p2, voided_by`).eq('id', matchId).maybeSingle(),
    'Could not load that match'
  );
  if (!row) throw ApiError.notFound('MATCH_NOT_FOUND', 'Match not found');
  const [disputes, activity] = await Promise.all([
    many(
      admin
        .from('match_disputes')
        .select('id, reason, details, status, resolution, created_at, resolved_at, reporter:users!match_disputes_reported_by_fkey(id, username)')
        .eq('match_id', matchId)
        .order('created_at', { ascending: false }),
      'Could not load disputes'
    ).catch(() => []),
    audit
      .list({ q: String(matchId), limit: 20 })
      .then((data) => data.activities.filter((entry) => entry.target_type === 'match' && String(entry.target_id) === String(matchId)))
      .catch(() => [])
  ]);
  return {
    match: { ...matchRow(row), board_state: row.board_state, rewards: { player1: { xp: row.xp_p1, coins: row.coins_p1, score: row.score_p1 }, player2: { xp: row.xp_p2, coins: row.coins_p2, score: row.score_p2 } } },
    disputes,
    activity
  };
}

async function voidMatch(actor, req, id, { reason } = {}) {
  const matchId = toId(id, 'match');
  const text = cleanText(reason, 300);
  if (text.length < 5) throw ApiError.badRequest('REASON_REQUIRED', 'Explain why this match is being voided (5+ characters)');
  let result;
  try {
    result = await rpc('void_match', { p_match_id: matchId, p_admin_id: actor.id, p_reason: text }, 'Could not void the match');
  } catch (error) {
    if (/MATCH_ALREADY_VOIDED/.test(String(error.message))) {
      throw ApiError.conflict('MATCH_ALREADY_VOIDED', 'This match has already been voided');
    }
    if (/MATCH_NOT_FOUND/.test(String(error.message))) throw ApiError.notFound('MATCH_NOT_FOUND', 'Match not found');
    throw error;
  }

  const match = result?.match || {};
  await Promise.all([
    notify(match.player1_id, {
      type: 'match',
      title: 'Match voided',
      description: `A ranked result was voided and its rewards reversed. Reason: ${text}`
    }),
    notify(match.player2_id, {
      type: 'match',
      title: 'Match voided',
      description: `A ranked result was voided and its rewards reversed. Reason: ${text}`
    })
  ]);
  await audit.record(actor, 'match.void', {
    targetType: 'match',
    targetId: matchId,
    details: { reason: text, coinsReversedP1: result?.coinsReversedP1, coinsReversedP2: result?.coinsReversedP2 },
    req
  });
  return {
    message: 'Match voided and rewards reversed',
    coinsReversedP1: result?.coinsReversedP1 || 0,
    coinsReversedP2: result?.coinsReversedP2 || 0
  };
}

async function cancelLive(actor, req, gameId) {
  const game = require('../../socket/game');
  let cancelled;
  try {
    cancelled = game.cancelLiveGame(String(gameId), { reason: 'Cancelled by an administrator', actor });
  } catch (error) {
    throw ApiError.notFound('LIVE_GAME_NOT_FOUND', 'That live game is no longer running');
  }
  if (!cancelled) {
    throw ApiError.notFound('LIVE_GAME_NOT_FOUND', 'That live game is no longer running');
  }
  await audit.record(actor, 'match.live.cancel', {
    targetType: 'live_game',
    targetId: String(gameId),
    req
  });
  return { message: 'Live game cancelled' };
}

async function listDisputes(query = {}) {
  const params = listParams(query, 25);
  const status = ['open', 'reviewing', 'resolved', 'rejected'].includes(query.status) ? query.status : null;
  let base = admin
    .from('match_disputes')
    .select(
      'id, match_id, reason, details, evidence_url, status, resolution, created_at, resolved_at, ' +
        'reporter:users!match_disputes_reported_by_fkey(id, username), resolver:users!match_disputes_resolved_by_fkey(id, username)',
      { count: 'exact' }
    );
  if (status) base = base.eq('status', status);
  const { data, error, count: total } = await base
    .order('created_at', { ascending: false })
    .range(params.from, params.to);
  if (error) throw new ApiError(502, 'DATABASE_ERROR', 'Could not load disputes');
  return pageResult(data || [], total, params);
}

async function resolveDispute(actor, req, id, { status, resolution, voidMatch: shouldVoid } = {}) {
  const disputeId = toId(id, 'dispute');
  const nextStatus = ['reviewing', 'resolved', 'rejected'].includes(status) ? status : null;
  if (!nextStatus) throw ApiError.badRequest('INVALID_STATUS', 'Choose reviewing, resolved or rejected');
  const note = cleanMultiline(resolution, 1000);
  if (nextStatus === 'resolved' && note.length < 5) {
    throw ApiError.badRequest('RESOLUTION_REQUIRED', 'Describe the resolution (5+ characters)');
  }

  const dispute = await one(
    admin.from('match_disputes').select('id, match_id, status, reported_by').eq('id', disputeId).maybeSingle(),
    'Could not load that dispute'
  );
  if (!dispute) throw ApiError.notFound('DISPUTE_NOT_FOUND', 'Dispute not found');

  const otherOpenDisputes = await count(
    admin
      .from('match_disputes')
      .select('id', { count: 'exact', head: true })
      .eq('match_id', dispute.match_id)
      .in('status', ['open', 'reviewing'])
      .neq('id', disputeId),
    'Could not check the other disputes for this match'
  );

  if (shouldVoid) {
    await voidMatch(actor, req, dispute.match_id, { reason: note || 'Dispute upheld by an administrator' });
  }

  const row = await one(
    admin
      .from('match_disputes')
      .update({
        status: nextStatus,
        resolution: note || null,
        resolved_by: nextStatus === 'resolved' || nextStatus === 'rejected' ? actor.id : null,
        resolved_at: nextStatus === 'resolved' || nextStatus === 'rejected' ? new Date().toISOString() : null
      })
      .eq('id', disputeId)
      .select('id, match_id, status, resolution, resolved_at')
      .single(),
    'Could not update the dispute'
  );

  if (!shouldVoid && ['resolved', 'rejected'].includes(nextStatus) && !otherOpenDisputes) {
    await one(
      admin
        .from('matches')
        .update({ status: 'settled' })
        .eq('id', dispute.match_id)
        .eq('status', 'disputed')
        .select('id')
        .maybeSingle(),
      'Could not restore the match status'
    );
  }
  if (dispute.reported_by) {
    await notify(dispute.reported_by, {
      type: 'system',
      title: 'Dispute update',
      description: note ? `Your match dispute was ${nextStatus}: ${note}` : `Your match dispute is now ${nextStatus}.`
    });
  }
  await audit.record(actor, 'dispute.update', {
    targetType: 'dispute',
    targetId: disputeId,
    details: { status: nextStatus, voided: Boolean(shouldVoid) },
    req
  });
  return { message: 'Dispute updated', dispute: row };
}

async function suspiciousMatches(query = {}) {
  const days = Math.min(Math.max(Number(query.days) || 7, 1), 30);
  const since = new Date(Date.now() - days * 86400000).toISOString();
  const rows = await many(
    admin
      .from('matches')
      .select(MATCH_COLUMNS)
      .gte('created_at', since)
      .eq('status', 'settled')
      .order('created_at', { ascending: false })
      .limit(500),
    'Could not analyse matches'
  );
  const pairCounts = new Map();
  rows.forEach((row) => {
    const key = [row.player1?.id, row.player2?.id].sort().join(':');
    pairCounts.set(key, (pairCounts.get(key) || 0) + 1);
  });
  const flagged = [];
  rows.forEach((row) => {
    const reasons = [];
    if (Number(row.duration_seconds) > 0 && Number(row.duration_seconds) < 12) reasons.push('Completed in under 12 seconds');
    const key = [row.player1?.id, row.player2?.id].sort().join(':');
    if ((pairCounts.get(key) || 0) >= 6) reasons.push(`${pairCounts.get(key)} games between the same two players`);
    if (reasons.length) {
      flagged.push({ match: matchRow(row), reasons });
    }
  });
  return { days, analysed: rows.length, flagged: flagged.slice(0, 100) };
}

function matchRow(row) {
  return {
    id: row.id,
    game_key: row.game_key,
    mode: row.mode,
    result: row.result,
    status: row.status || 'settled',
    duration_seconds: row.duration_seconds,
    created_at: row.created_at,
    voided_at: row.voided_at,
    void_reason: row.void_reason,
    player1: row.player1
      ? { id: row.player1.id, username: row.player1.username, avatar_emoji: row.player1.avatar_emoji, avatar_url: row.player1.avatar_url, level: row.player1.level, rank_title: rankTitleForScore(row.player1.score, row.player1.rank_title) }
      : null,
    player2: row.player2
      ? { id: row.player2.id, username: row.player2.username, avatar_emoji: row.player2.avatar_emoji, avatar_url: row.player2.avatar_url, level: row.player2.level, rank_title: rankTitleForScore(row.player2.score, row.player2.rank_title) }
      : null
  };
}

module.exports = {
  listMatches,
  matchDetail,
  voidMatch,
  cancelLive,
  listDisputes,
  resolveDispute,
  suspiciousMatches
};
