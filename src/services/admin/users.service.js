'use strict';

const { admin, one, many, count, ApiError, cleanText, cleanMultiline, adminService, adminSecurity, audit, invalidateUserCache, USER_FILTERS, SORTS, USER_LIST_COLUMNS, toId, listParams, searchTerm, dateRange, pageResult, safeUser, safeLiveGames, notify } = require('./_shared');

async function listUsers(query = {}) {
  const params = listParams(query);
  const status = USER_FILTERS.has(query.status) ? query.status : 'all';
  const term = searchTerm(query.q);
  const sort = SORTS[query.sort] || SORTS.newest;
  const range = dateRange(query);

  let base = admin.from('users').select(USER_LIST_COLUMNS, { count: 'exact' }).eq('is_bot', false);
  if (term) base = base.or(`username.ilike.%${term}%,email.ilike.%${term}%`);
  if (status === 'online') base = base.eq('is_online', true);
  if (status === 'banned') base = base.eq('is_banned', true);
  if (status === 'suspended') {
    base = base.eq('is_banned', true).gt('banned_until', new Date().toISOString());
  }
  if (status === 'admins') base = base.eq('is_admin', true);
  if (status === 'verified') base = base.eq('is_verified', true);
  if (status === 'unverified') base = base.eq('is_verified', false);
  if (status === 'inactive') {
    base = base.lt('last_seen', new Date(Date.now() - 30 * 86400000).toISOString());
  }
  if (range.from) base = base.gte('created_at', range.from);
  if (range.to) base = base.lte('created_at', range.to);

  const { data, error, count: total } = await base
    .order(sort[0], { ascending: sort[1] })
    .order('id', { ascending: false })
    .range(params.from, params.to);
  if (error) throw new ApiError(502, 'DATABASE_ERROR', 'Could not load players');

  const result = pageResult((data || []).map(safeUser), total, params);
  if (query.counts === '1') result.counts = await userCounts();
  return result;
}

async function userCounts() {
  const [all, online, banned, verified, admins, suspended] = await Promise.all([
    count(admin.from('users').select('id', { count: 'exact', head: true }).eq('is_bot', false)).catch(() => 0),
    count(admin.from('users').select('id', { count: 'exact', head: true }).eq('is_bot', false).eq('is_online', true)).catch(() => 0),
    count(admin.from('users').select('id', { count: 'exact', head: true }).eq('is_bot', false).eq('is_banned', true)).catch(() => 0),
    count(admin.from('users').select('id', { count: 'exact', head: true }).eq('is_bot', false).eq('is_verified', true)).catch(() => 0),
    count(admin.from('users').select('id', { count: 'exact', head: true }).eq('is_admin', true)).catch(() => 0),
    count(
      admin
        .from('users')
        .select('id', { count: 'exact', head: true })
        .eq('is_banned', true)
        .gt('banned_until', new Date().toISOString())
    ).catch(() => 0)
  ]);
  return { all, online, banned, verified, admins, suspended };
}

async function userDetail(id) {
  const userId = toId(id, 'player');
  const base = await adminService.userDetail(userId);
  const [security, verification, restrictions, loginEvents, reports, coinStats, activeGames] = await Promise.all([
    one(admin.from('admin_security').select('role, is_active, totp_enabled, require_2fa').eq('user_id', userId).maybeSingle(), 'Could not load the role').catch(() => null),
    one(admin.from('users').select('is_verified, verification_note').eq('id', userId).maybeSingle(), 'Could not load verification').catch(() => null),
    many(
      admin
        .from('user_restrictions')
        .select('id, type, reason, expires_at, created_at, revoked_at')
        .eq('user_id', userId)
        .order('created_at', { ascending: false })
        .limit(20),
      'Could not load restrictions'
    ).catch(() => []),
    many(
      admin
        .from('admin_login_events')
        .select('id, ip, user_agent, success, reason, risk_level, created_at')
        .eq('user_id', userId)
        .order('created_at', { ascending: false })
        .limit(20),
      'Could not load login history'
    ).catch(() => []),
    many(
      admin
        .from('content_reports')
        .select('id, target_type, reason, details, status, created_at')
        .eq('target_type', 'user')
        .eq('target_id', String(userId))
        .order('created_at', { ascending: false })
        .limit(10),
      'Could not load reports'
    ).catch(() => []),
    one(
      admin
        .from('coin_transactions')
        .select('amount')
        .eq('user_id', userId)
        .limit(500),
      'Could not load coin history'
    ).catch(() => []),
    Promise.resolve(safeLiveGames().filter((game) => game.players?.some((player) => String(player.id) === String(userId))))
  ]);
  // A revoked security row must not surface as an active role. Treat it the
  // same as no admin identity so badges and role fields cannot go stale.
  const activeSecurity = security?.is_active ? security : null;
  const sessions = activeSecurity
    ? await adminSecurity.listSessions(userId, { limit: 10 }).catch(() => [])
    : [];

  const banHistory = await many(
    admin
      .from('admin_activity')
      .select('id, action, admin_username, details, created_at')
      .eq('target_type', 'user')
      .eq('target_id', String(userId))
      .in('action', ['user.ban', 'user.suspend', 'user.unban'])
      .order('created_at', { ascending: false })
      .limit(20),
    'Could not load ban history'
  ).catch(() => []);

  // `adminService.userDetail` nests the account row under `user`.
  const account = base?.user || base || {};
  const currentBan = account.is_banned
    ? {
        reason: account.ban_reason || '',
        banned_until: account.banned_until || null,
        permanent: !account.banned_until,
        banned_at: (banHistory.find((row) => row.action !== 'user.unban') || {}).created_at || null
      }
    : null;

  const amounts = Array.isArray(coinStats) ? coinStats : [];
  return {
    ...base,
    banHistory,
    currentBan,
    verification: {
      is_verified: Boolean(verification?.is_verified),
      note: verification?.verification_note || null
    },
    security: activeSecurity,
    restrictions,
    loginEvents,
    reports,
    sessions,
    activeGames,
    coinSummary: {
      lifetimeEarned: amounts.filter((row) => row.amount > 0).reduce((sum, row) => sum + Number(row.amount), 0),
      lifetimeSpent: Math.abs(amounts.filter((row) => row.amount < 0).reduce((sum, row) => sum + Number(row.amount), 0)),
      sampledTransactions: amounts.length
    }
  };
}

async function updateUser(actor, req, id, patch = {}) {
  const userId = toId(id, 'player');
  const target = await one(
    admin.from('users').select(USER_LIST_COLUMNS).eq('id', userId).maybeSingle(),
    'Could not load that player'
  );
  if (!target) throw ApiError.notFound('USER_NOT_FOUND', 'Player not found');
  if (target.is_bot) throw ApiError.badRequest('BOT_ACCOUNT', 'Bot accounts cannot be edited here');

  const update = {};
  if (patch.username !== undefined) {
    const username = cleanText(patch.username, 20);
    if (!/^[a-zA-Z0-9_ ]{3,20}$/.test(username)) {
      throw ApiError.badRequest('INVALID_USERNAME', 'Usernames are 3–20 letters, numbers, spaces or underscores');
    }
    if (username.toLowerCase() !== String(target.username).toLowerCase()) {
      const escaped = username.replace(/[\\%_]/g, '\\$&');
      const existing = await one(
        admin.from('users').select('id').ilike('username', escaped).maybeSingle(),
        'Could not check the username'
      );
      if (existing) throw ApiError.conflict('USERNAME_TAKEN', 'That username is already in use');
    }
    update.username = username;
  }
  if (patch.bio !== undefined) update.bio = cleanMultiline(patch.bio, 280);
  if (patch.avatar_emoji !== undefined) update.avatar_emoji = cleanText(patch.avatar_emoji, 8) || '👤';
  if (patch.is_verified !== undefined) update.is_verified = Boolean(patch.is_verified);
  if (patch.verification_note !== undefined) update.verification_note = cleanText(patch.verification_note, 300);

  if (!Object.keys(update).length) throw ApiError.badRequest('NO_CHANGES', 'No permitted fields were supplied');

  const row = await one(
    admin.from('users').update(update).eq('id', userId).select(USER_LIST_COLUMNS).single(),
    'Could not update the player'
  );
  if (update.is_verified === true) {
    await notify(userId, {
      type: 'system',
      title: 'Account verified',
      description: 'Your TicTacArena account is now verified. The badge is visible on your profile.'
    });
  }

  invalidateUserCache(userId);
  await audit.record(actor, 'user.update', {
    targetType: 'user',
    targetId: userId,
    details: { fields: Object.keys(update) },
    req
  });
  return { message: 'Player updated', user: safeUser(row) };
}

/**
 * Only the owner and super admins may sanction another administrator. This
 * stops a moderator or a regular admin from removing a peer by accident.
 */
async function assertBanPermission(req, target) {
  if (adminSecurity.isOwnerEmail(target)) {
    throw ApiError.forbidden('OWNER_PROTECTED', 'The site owner account cannot be moderated here');
  }
  if (!target.is_admin) return;

  const access = req?.adminAccess;
  if (access?.is_owner) return;
  if (access?.role !== 'super_admin') {
    throw ApiError.forbidden(
      'ADMIN_PROTECTED',
      'Only a super admin can sanction another administrator.'
    );
  }
  const security = await adminSecurity.securityRow(target.id).catch(() => null);
  if (security?.role === 'super_admin') {
    throw ApiError.forbidden('ADMIN_PROTECTED', 'Only the owner can sanction a super admin.');
  }
}

async function setBan(actor, req, id, { ban, reason, durationHours, note, expiresAt } = {}) {
  const userId = toId(id, 'player');
  if (String(actor.id) === String(userId)) throw ApiError.badRequest('CANNOT_BAN_SELF', 'You cannot moderate your own account');
  const target = await one(
    admin
      .from('users')
      .select('id, username, is_bot, email, is_admin, is_banned, banned_until, last_admin_action_at, session_invalid_before')
      .eq('id', userId)
      .maybeSingle(),
    'Could not load that player'
  );
  if (!target) throw ApiError.notFound('USER_NOT_FOUND', 'Player not found');
  if (target.is_bot) throw ApiError.badRequest('BOT_ACCOUNT', 'Bot accounts cannot be banned');
  await assertBanPermission(req, target);

  const now = Date.now();
  const currentlyBanned =
    Boolean(target.is_banned) &&
    (!target.banned_until || new Date(target.banned_until).getTime() > now);

  if (ban && currentlyBanned) {
    throw ApiError.conflict('ALREADY_BANNED', 'This account is already banned. Lift the current ban first.');
  }
  if (!ban && !target.is_banned) {
    throw ApiError.conflict('NOT_BANNED', 'This account is not banned.');
  }

  let untilIso = null;
  let hours = 0;
  if (ban) {
    if (expiresAt) {
      const parsed = new Date(expiresAt);
      if (Number.isNaN(parsed.getTime())) {
        throw ApiError.badRequest('INVALID_EXPIRY', 'Enter a valid ban expiry date.');
      }
      if (parsed.getTime() <= now + 60_000) {
        throw ApiError.badRequest('INVALID_EXPIRY', 'The ban expiry must be in the future.');
      }
      untilIso = parsed.toISOString();
      hours = Math.max(1, Math.round((parsed.getTime() - now) / 3600000));
    } else {
      hours = Math.min(Math.max(Number(durationHours) || 0, 0), 24 * 365);
      untilIso = hours > 0 ? new Date(now + hours * 3600000).toISOString() : null;
    }
  }

  const cleanReason = cleanText(reason, 300) || 'Moderated by an administrator';
  const internalNote = cleanText(note, 500);
  const actionAt = new Date(now).toISOString();

  // Ban enforcement is checked on every authenticated request and socket
  // event. Keeping the existing session token valid lets the same guest
  // identity return after an unban or expiry. Only a legacy ban that wrote
  // session_invalid_before is cleared here, and only when that revocation came
  // from the ban itself.
  const banService = require('../ban.service');
  const releaseLegacyRevocation = !ban && banService.isBanSessionRevocation(target);
  const update = ban
    ? {
        is_banned: true,
        is_online: false,
        ban_reason: cleanReason,
        banned_by: actor.id,
        banned_until: untilIso,
        last_admin_action_at: actionAt
      }
    : {
        is_banned: false,
        is_online: false,
        ban_reason: null,
        banned_by: null,
        banned_until: null,
        last_admin_action_at: actionAt,
        ...(releaseLegacyRevocation ? { session_invalid_before: null } : {})
      };

  await one(
    admin.from('users').update(update).eq('id', userId).select('id').single(),
    'Could not update the account'
  );

  invalidateUserCache(userId);
  banService.markBanChanged();

  let live = { endedGames: 0, sockets: 0 };
  try {
    const socketBan = require('../../socket/ban');
    if (ban) {
      live = socketBan.enforceBan(
        { id: userId, username: target.username },
        { reason: cleanReason, bannedUntil: untilIso }
      );
    } else {
      socketBan.notifyUnban({ id: userId, username: target.username });
    }
  } catch (error) {
    console.warn('[admin] realtime ban sync failed:', error.message);
  }

  if (!ban) {
    await notify(userId, {
      type: 'system',
      title: 'Account restored',
      description: 'Your account has been restored. Please follow the arena rules to keep it in good standing.'
    });
  }

  const auditAction = ban ? (untilIso ? 'user.suspend' : 'user.ban') : 'user.unban';
  await audit.record(actor, auditAction, {
    targetType: 'user',
    targetId: userId,
    details: {
      username: target.username,
      reason: ban ? cleanReason : null,
      note: internalNote || null,
      durationHours: ban ? hours || null : null,
      expires_at: untilIso,
      permanent: Boolean(ban && !untilIso),
      ended_games: live.endedGames,
      disconnected_sockets: live.sockets
    },
    req
  });

  return {
    message: ban
      ? untilIso
        ? `Player suspended until ${new Date(untilIso).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })}`
        : 'Player permanently banned'
      : 'Player unbanned',
    is_banned: Boolean(ban),
    banned_until: untilIso,
    permanent: Boolean(ban && !untilIso),
    reason: ban ? cleanReason : null,
    note: internalNote || null,
    live
  };
}

async function setVerification(actor, req, id, { verified, note } = {}) {
  const userId = toId(id, 'player');
  const row = await one(
    admin
      .from('users')
      .update({
        is_verified: Boolean(verified),
        verification_note: cleanText(note, 300) || null
      })
      .eq('id', userId)
      .select('id, username, is_verified')
      .maybeSingle(),
    'Could not update verification'
  );
  if (!row) throw ApiError.notFound('USER_NOT_FOUND', 'Player not found');
  invalidateUserCache(userId);
  await notify(userId, {
    type: 'system',
    title: row.is_verified ? 'Account verified' : 'Verification removed',
    description: row.is_verified
      ? 'Your account is now verified. The badge is visible on your profile.'
      : 'Your account verification badge was removed. Contact support if you believe this is a mistake.'
  });
  await audit.record(actor, row.is_verified ? 'user.verify' : 'user.unverify', {
    targetType: 'user',
    targetId: userId,
    details: { username: row.username, note: cleanText(note, 300) || null },
    req
  });
  return { message: row.is_verified ? 'Account verified' : 'Verification removed', user: row };
}

async function bulkUsers(actor, req, { ids, action, message } = {}) {
  const list = [...new Set((Array.isArray(ids) ? ids : []).map(Number).filter((id) => Number.isInteger(id) && id > 0))];
  if (!list.length) throw ApiError.badRequest('NO_USERS', 'Select at least one player');
  if (list.length > 100) throw ApiError.badRequest('TOO_MANY_USERS', 'Select 100 players or fewer at a time');

  const results = [];
  for (const id of list) {
    try {
      if (action === 'ban') await setBan(actor, req, id, { ban: true });
      else if (action === 'unban') await setBan(actor, req, id, { ban: false });
      else if (action === 'verify') await setVerification(actor, req, id, { verified: true });
      else if (action === 'unverify') await setVerification(actor, req, id, { verified: false });
      else if (action === 'notify') {
        const text = cleanText(message, 500);
        if (!text) throw ApiError.badRequest('EMPTY_MESSAGE', 'Write a notification message');
        await adminService.notifyUser(actor, id, text);
      } else {
        throw ApiError.badRequest('INVALID_BULK_ACTION', 'Choose a supported bulk action');
      }
      results.push({ id, ok: true });
    } catch (error) {
      results.push({ id, ok: false, error: error.message || 'Failed' });
    }
  }
  await audit.record(actor, `user.bulk.${action}`, {
    targetType: 'user',
    targetId: null,
    details: { requested: list.length, succeeded: results.filter((row) => row.ok).length },
    req
  });
  return {
    message: `${results.filter((row) => row.ok).length} of ${list.length} players updated`,
    results
  };
}

async function setUserRole(actor, req, id, { role, overrides } = {}) {
  return adminSecurity.setRole(
    { ...req.adminAccess, user: actor, username: actor.username },
    id,
    role,
    overrides,
    req
  );
}

module.exports = {
  listUsers,
  userCounts,
  userDetail,
  updateUser,
  setBan,
  setVerification,
  bulkUsers,
  setUserRole
};
