'use strict';

const { admin, one, many, rpc, count, ApiError, cleanText, cleanMultiline, audit, TOURNAMENT_STATUSES, TOURNAMENT_FORMATS, TOURNAMENT_COLUMNS, toId, listParams, searchTerm, pageResult, notify } = require('./_shared');

async function listTournaments(query = {}) {
  const params = listParams(query, 25);
  const status = TOURNAMENT_STATUSES.has(query.status) ? query.status : null;
  const term = searchTerm(query.q);
  let base = admin
    .from('tournaments')
    .select(`${TOURNAMENT_COLUMNS}, tournament_entries(count)`, { count: 'exact' });
  if (status) base = base.eq('status', status);
  if (term) base = base.ilike('name', `%${term}%`);
  const { data, error, count: total } = await base
    .order('starts_at', { ascending: false, nullsFirst: false })
    .order('id', { ascending: false })
    .range(params.from, params.to);
  if (error) throw new ApiError(502, 'DATABASE_ERROR', 'Could not load tournaments');
  return pageResult((data || []).map(tournamentRow), total, params);
}

async function tournamentDetail(id) {
  const tournamentId = toId(id, 'tournament');
  const row = await one(
    admin
      .from('tournaments')
      .select(`${TOURNAMENT_COLUMNS}, tournament_entries(count)`)
      .eq('id', tournamentId)
      .maybeSingle(),
    'Could not load that tournament'
  );
  if (!row) throw ApiError.notFound('TOURNAMENT_NOT_FOUND', 'Tournament not found');
  const entries = await many(
    admin
      .from('tournament_entries')
      .select('user_id, joined_at, user:users(id, username, avatar_emoji, avatar_url, level, rank_title, score, wins, losses)')
      .eq('tournament_id', tournamentId)
      .order('joined_at', { ascending: true }),
    'Could not load entrants'
  );
  return {
    tournament: tournamentRow(row),
    entries: entries.map((entry) => ({ user_id: entry.user_id, joined_at: entry.joined_at, user: entry.user }))
  };
}

async function saveTournament(actor, req, input = {}) {
  const payload = normalizeTournament(input);
  const id = input.id ? toId(input.id, 'tournament') : null;
  if (id) {
    const existing = await one(admin.from('tournaments').select('id, status').eq('id', id).maybeSingle(), 'Could not load that tournament');
    if (!existing) throw ApiError.notFound('TOURNAMENT_NOT_FOUND', 'Tournament not found');
    if (existing.status === 'completed' && payload.status !== 'completed') {
      throw ApiError.badRequest('TOURNAMENT_COMPLETED', 'A completed tournament cannot be reopened');
    }
    const row = await one(
      admin
        .from('tournaments')
        .update({
          ...payload,
          completed_at: payload.status === 'completed' ? new Date().toISOString() : null,
          cancelled_reason: payload.status === 'cancelled' ? cleanText(input.cancelled_reason, 300) || null : null
        })
        .eq('id', id)
        .select(TOURNAMENT_COLUMNS)
        .single(),
      'Could not update the tournament'
    );
    await audit.record(actor, 'tournament.update', { targetType: 'tournament', targetId: id, details: { name: row.name, status: row.status }, req });
    return { message: 'Tournament updated', tournament: tournamentRow(row) };
  }

  const row = await one(
    admin
      .from('tournaments')
      .insert({ ...payload, created_by: actor.id })
      .select(TOURNAMENT_COLUMNS)
      .single(),
    'Could not create the tournament'
  );
  await audit.record(actor, 'tournament.create', { targetType: 'tournament', targetId: row.id, details: { name: row.name }, req });
  return { message: 'Tournament created', tournament: tournamentRow(row) };
}

async function deleteTournament(actor, req, id) {
  const tournamentId = toId(id, 'tournament');
  const row = await one(admin.from('tournaments').select('id, name').eq('id', tournamentId).maybeSingle(), 'Could not load that tournament');
  if (!row) throw ApiError.notFound('TOURNAMENT_NOT_FOUND', 'Tournament not found');
  await one(admin.from('tournaments').delete().eq('id', tournamentId).select('id'), 'Could not delete the tournament');
  await audit.record(actor, 'tournament.delete', { targetType: 'tournament', targetId: tournamentId, details: { name: row.name }, req });
  return { message: 'Tournament deleted' };
}

async function generateBracket(actor, req, id) {
  const detail = await tournamentDetail(id);
  const tournament = detail.tournament;
  if (!detail.entries.length) throw ApiError.badRequest('NO_ENTRANTS', 'At least one entrant is required');
  if (tournament.bracket?.rounds?.length) {
    throw ApiError.conflict('BRACKET_EXISTS', 'A bracket already exists for this tournament');
  }
  const entrants = detail.entries
    .map((entry) => makeEntrant(entry.user))
    .filter(Boolean)
    .sort((a, b) => Number(a.id) - Number(b.id));
  const rounds = [{ round: 1, matches: buildFirstRound(entrants) }];
  const bracket = { rounds, champion: null, generatedAt: new Date().toISOString() };
  const row = await one(
    admin
      .from('tournaments')
      .update({ bracket, status: 'live', completed_at: null })
      .eq('id', tournament.id)
      .select('id, bracket, status')
      .single(),
    'Could not build the bracket'
  );
  await audit.record(actor, 'tournament.bracket.generate', {
    targetType: 'tournament',
    targetId: tournament.id,
    details: { entrants: entrants.length, rounds: rounds.length },
    req
  });
  return { message: 'Bracket generated', bracket: row.bracket, status: row.status };
}

async function advanceBracket(actor, req, id, { round, matchIndex, winnerId } = {}) {
  const tournamentId = toId(id, 'tournament');
  const roundNumber = Number(round);
  const index = Number(matchIndex);
  const winner = Number(winnerId);
  if (!Number.isInteger(roundNumber) || roundNumber < 1) throw ApiError.badRequest('INVALID_ROUND', 'Choose a valid round');
  if (!Number.isInteger(index) || index < 0) throw ApiError.badRequest('INVALID_MATCH', 'Choose a valid bracket match');
  if (!Number.isInteger(winner) || winner <= 0) throw ApiError.badRequest('INVALID_WINNER', 'Choose the winning player');

  const row = await one(
    admin.from('tournaments').select('id, bracket, status').eq('id', tournamentId).maybeSingle(),
    'Could not load that tournament'
  );
  if (!row) throw ApiError.notFound('TOURNAMENT_NOT_FOUND', 'Tournament not found');
  const bracket = row.bracket || { rounds: [], champion: null };
  const rounds = Array.isArray(bracket.rounds) ? bracket.rounds : [];
  const current = rounds[roundNumber - 1];
  if (!current) throw ApiError.badRequest('ROUND_NOT_FOUND', 'That round has not been generated yet');
  const match = current.matches?.[index];
  if (!match) throw ApiError.badRequest('MATCH_NOT_FOUND', 'That bracket match does not exist');
  if (![match.player1?.id, match.player2?.id].includes(winner)) {
    throw ApiError.badRequest('INVALID_WINNER', 'That player is not in this match');
  }
  match.winnerId = winner;
  match.status = 'completed';

  const allDecided = current.matches.every((entry) => entry.winnerId);
  if (allDecided && !rounds[roundNumber]) {
    const winners = current.matches.map((entry) => entry.player1?.id === entry.winnerId ? entry.player1 : entry.player2);
    if (winners.length <= 1) {
      bracket.champion = winners[0] || null;
    } else {
      rounds.push({ round: roundNumber + 1, matches: buildFirstRound(winners) });
    }
  } else if (allDecided && rounds[roundNumber] && rounds[roundNumber].matches.every((entry) => entry.winnerId)) {
    bracket.champion = bracket.champion || null;
  }

  const finalRound = rounds[rounds.length - 1];
  if (finalRound?.matches?.length === 1 && finalRound.matches[0].winnerId) {
    bracket.champion = finalRound.matches[0].player1?.id === finalRound.matches[0].winnerId
      ? finalRound.matches[0].player1
      : finalRound.matches[0].player2;
  }

  const update = { bracket };
  if (bracket.champion) {
    update.status = 'completed';
    update.completed_at = new Date().toISOString();
  }
  const saved = await one(
    admin.from('tournaments').update(update).eq('id', tournamentId).select('bracket, status, completed_at').single(),
    'Could not save the bracket'
  );
  await audit.record(actor, 'tournament.bracket.advance', {
    targetType: 'tournament',
    targetId: tournamentId,
    details: { round: roundNumber, matchIndex: index, winnerId: winner },
    req
  });
  return { message: bracket.champion ? `${bracket.champion.username} wins the tournament` : 'Bracket updated', ...saved };
}

async function removeEntrant(actor, req, id, userId) {
  const tournamentId = toId(id, 'tournament');
  const playerId = toId(userId, 'player');
  const tournament = await one(
    admin.from('tournaments').select('id, name, status, entry_fee').eq('id', tournamentId).maybeSingle(),
    'Could not load that tournament'
  );
  if (!tournament) throw ApiError.notFound('TOURNAMENT_NOT_FOUND', 'Tournament not found');
  if (tournament.status === 'live') throw ApiError.badRequest('TOURNAMENT_LIVE', 'Entrants cannot be removed from a live tournament');

  const entry = await one(
    admin.from('tournament_entries').select('user_id').eq('tournament_id', tournamentId).eq('user_id', playerId).maybeSingle(),
    'Could not load that entry'
  );
  if (!entry) throw ApiError.notFound('NOT_REGISTERED', 'That player is not registered');

  await one(
    admin.from('tournament_entries').delete().eq('tournament_id', tournamentId).eq('user_id', playerId).select('user_id'),
    'Could not remove the entrant'
  );

  let refunded = 0;
  if (Number(tournament.entry_fee) > 0) {
    const existing = await one(
      admin
        .from('coin_transactions')
        .select('id')
        .eq('user_id', playerId)
        .eq('reference_type', 'refund')
        .eq('reference_id', `tournament_remove:${tournamentId}`)
        .maybeSingle(),
      'Could not check the refund'
    );
    if (!existing) {
      await rpc(
        'credit_coins',
        {
          p_user_id: playerId,
          p_amount: Number(tournament.entry_fee),
          p_type: 'refund',
          p_description: `Entry fee refunded: ${tournament.name}`,
          p_reference_type: 'refund',
          p_reference_id: `tournament_remove:${tournamentId}`
        },
        'Could not refund the entry fee'
      ).catch(() => null);
      refunded = Number(tournament.entry_fee);
    }
  }

  await notify(playerId, {
    type: 'system',
    title: `Removed from ${tournament.name}`,
    description: refunded
      ? `An administrator removed your entry. ${refunded.toLocaleString()} coins were refunded to your wallet.`
      : 'An administrator removed your entry from this tournament.'
  });
  await audit.record(actor, 'tournament.entrant.remove', {
    targetType: 'tournament',
    targetId: tournamentId,
    details: { userId: playerId, refunded },
    req
  });
  return { message: 'Entrant removed', refunded };
}

async function rewardTournament(actor, req, id, { payouts } = {}) {
  const tournamentId = toId(id, 'tournament');
  const tournament = await one(
    admin.from('tournaments').select('id, name, reward_structure, bracket, status').eq('id', tournamentId).maybeSingle(),
    'Could not load that tournament'
  );
  if (!tournament) throw ApiError.notFound('TOURNAMENT_NOT_FOUND', 'Tournament not found');

  let plan = Array.isArray(payouts) ? payouts : [];
  if (!plan.length) {
    const structure = (Array.isArray(tournament.reward_structure) ? tournament.reward_structure : [])
      .slice()
      .sort((a, b) => Number(a.place) - Number(b.place));
    const bracket = tournament.bracket || {};
    const finalRound = bracket.rounds?.[bracket.rounds.length - 1];
    const finalMatch = finalRound?.matches?.[0];
    const champion = bracket.champion;
    const runnerUp = finalMatch
      ? finalMatch.player1?.id === finalMatch.winnerId
        ? finalMatch.player2
        : finalMatch.player1
      : null;
    const winnersByPlace = [champion, runnerUp];
    plan = structure
      .filter((entry) => Number(entry.coins) > 0)
      .slice(0, winnersByPlace.length)
      .map((entry, index) => ({ userId: winnersByPlace[index]?.id, coins: entry.coins, place: entry.place }));
    plan = plan.filter((entry) => entry.userId);
  }

  if (!plan.length) throw ApiError.badRequest('NO_PAYOUTS', 'Configure a reward structure or supply payouts');

  const results = [];
  for (const payout of plan) {
    const playerId = toId(payout.userId, 'player');
    const coins = Math.min(Math.max(Number(payout.coins) || 0, 1), 10000000);
    const referenceId = `${tournamentId}:${playerId}`;
    const existing = await one(
      admin
        .from('coin_transactions')
        .select('id')
        .eq('user_id', playerId)
        .eq('reference_type', 'tournament_reward')
        .eq('reference_id', referenceId)
        .maybeSingle(),
      'Could not check the payout'
    );
    if (existing) {
      results.push({ userId: playerId, coins: 0, skipped: true, reason: 'Already rewarded' });
      continue;
    }
    try {
      await rpc(
        'credit_coins',
        {
          p_user_id: playerId,
          p_amount: coins,
          p_type: 'admin_gift',
          p_description: `${tournament.name} — place #${payout.place || results.length + 1}`,
          p_reference_type: 'tournament_reward',
          p_reference_id: referenceId
        },
        'Could not pay a tournament reward'
      );
      await notify(playerId, {
        type: 'reward',
        title: `🏆 ${tournament.name} reward`,
        description: `You earned ${coins.toLocaleString()} coins for place #${payout.place || results.length + 1}.`
      });
      results.push({ userId: playerId, coins, skipped: false });
    } catch (error) {
      results.push({ userId: playerId, coins: 0, skipped: true, reason: error.message || 'Payout failed' });
    }
  }

  await audit.record(actor, 'tournament.reward', {
    targetType: 'tournament',
    targetId: tournamentId,
    details: { paid: results.filter((row) => !row.skipped).length, plan },
    req
  });
  return {
    message: `${results.filter((row) => !row.skipped).length} tournament payouts sent`,
    results
  };
}

async function cancelTournament(actor, req, id, { reason, refund = true } = {}) {
  const tournamentId = toId(id, 'tournament');
  const tournament = await one(
    admin.from('tournaments').select('id, name, status, entry_fee').eq('id', tournamentId).maybeSingle(),
    'Could not load that tournament'
  );
  if (!tournament) throw ApiError.notFound('TOURNAMENT_NOT_FOUND', 'Tournament not found');
  if (tournament.status === 'completed') throw ApiError.badRequest('TOURNAMENT_COMPLETED', 'A completed tournament cannot be cancelled');

  const entries = await many(
    admin.from('tournament_entries').select('user_id').eq('tournament_id', tournamentId),
    'Could not load entrants'
  );
  await one(
    admin
      .from('tournaments')
      .update({ status: 'cancelled', cancelled_reason: cleanText(reason, 300) || 'Cancelled by an administrator' })
      .eq('id', tournamentId)
      .select('id')
      .single(),
    'Could not cancel the tournament'
  );

  let refunded = 0;
  if (refund && Number(tournament.entry_fee) > 0) {
    for (const entry of entries) {
      await notify(entry.user_id, {
        type: 'system',
        title: `${tournament.name} cancelled`,
        description: `The tournament was cancelled. Your ${Number(tournament.entry_fee).toLocaleString()} coin entry fee will be refunded.`
      });
      const existing = await one(
        admin
          .from('coin_transactions')
          .select('id')
          .eq('user_id', entry.user_id)
          .eq('reference_type', 'refund')
          .eq('reference_id', `tournament_cancel:${tournamentId}`)
          .maybeSingle(),
        'Could not check refunds'
      );
      if (existing) continue;
      try {
        await rpc(
          'credit_coins',
          {
            p_user_id: entry.user_id,
            p_amount: Number(tournament.entry_fee),
            p_type: 'refund',
            p_description: `Refund: ${tournament.name} was cancelled`,
            p_reference_type: 'refund',
            p_reference_id: `tournament_cancel:${tournamentId}`
          },
          'Could not refund an entrant'
        );
        refunded += 1;
      } catch (_) {

      }
    }
  } else {
    for (const entry of entries) {
      await notify(entry.user_id, {
        type: 'system',
        title: `${tournament.name} cancelled`,
        description: 'The tournament was cancelled by the arena team.'
      });
    }
  }

  await audit.record(actor, 'tournament.cancel', {
    targetType: 'tournament',
    targetId: tournamentId,
    details: { reason: cleanText(reason, 300), refunded },
    req
  });
  return { message: 'Tournament cancelled', refunded };
}

function tournamentRow(row) {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    rules: row.rules || '',
    format: row.format,
    mode: row.mode,
    prize_pool: row.prize_pool,
    entry_fee: row.entry_fee,
    max_players: row.max_players,
    status: row.status,
    starts_at: row.starts_at,
    created_at: row.created_at,
    completed_at: row.completed_at,
    cancelled_reason: row.cancelled_reason,
    reward_structure: Array.isArray(row.reward_structure) ? row.reward_structure : [],
    bracket: row.bracket || { rounds: [], champion: null },
    entry_count: Number(row.tournament_entries?.[0]?.count || 0)
  };
}

function normalizeTournament(input = {}) {
  const name = cleanText(input.name, 80);
  if (name.length < 3) throw ApiError.badRequest('INVALID_NAME', 'Tournament name must be at least 3 characters');
  const format = TOURNAMENT_FORMATS.has(input.format) ? input.format : 'single_elimination';
  const mode = ['ranked', 'friendly'].includes(input.mode) ? input.mode : 'ranked';
  const status = TOURNAMENT_STATUSES.has(input.status) ? input.status : 'draft';
  const maxPlayers = Math.min(Math.max(Number(input.max_players) || 16, 2), 256);
  const entryFee = Math.min(Math.max(Number(input.entry_fee) || 0, 0), 1000000);
  const prizePool = Math.min(Math.max(Number(input.prize_pool) || 0, 0), 10000000);
  const startsAt = input.starts_at ? new Date(input.starts_at) : null;
  if (startsAt && Number.isNaN(startsAt.getTime())) throw ApiError.badRequest('INVALID_DATE', 'Enter a valid start date');

  const rewardStructure = Array.isArray(input.reward_structure)
    ? input.reward_structure
        .map((entry) => ({
          place: Math.min(Math.max(Number(entry?.place) || 1, 1), 64),
          coins: Math.min(Math.max(Number(entry?.coins) || 0, 0), 10000000)
        }))
        .filter((entry) => entry.coins > 0)
        .slice(0, 16)
    : [];

  return {
    name,
    description: cleanMultiline(input.description, 2000),
    rules: cleanMultiline(input.rules, 5000),
    format,
    mode,
    max_players: maxPlayers,
    entry_fee: entryFee,
    prize_pool: prizePool,
    status,
    starts_at: startsAt ? startsAt.toISOString() : null,
    reward_structure: rewardStructure
  };
}

function makeEntrant(user) {
  return user ? { id: user.id, username: user.username, avatar_emoji: user.avatar_emoji || '👤' } : null;
}

function buildFirstRound(entrants) {
  const matches = [];
  const pool = entrants.slice();
  let bye = null;
  if (pool.length % 2 === 1) bye = pool.pop();
  for (let index = 0; index < pool.length; index += 2) {
    matches.push({
      id: `r1m${matches.length + 1}`,
      player1: pool[index] || null,
      player2: pool[index + 1] || null,
      winnerId: null,
      status: 'pending'
    });
  }
  if (bye) {
    matches.push({ id: `r1m${matches.length + 1}`, player1: bye, player2: null, winnerId: bye.id, status: 'bye' });
  }
  return matches;
}

module.exports = {
  listTournaments,
  tournamentDetail,
  saveTournament,
  deleteTournament,
  generateBracket,
  advanceBracket,
  removeEntrant,
  rewardTournament,
  cancelTournament
};
