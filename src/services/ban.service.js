'use strict';

const { admin } = require('../utils/db');
const { ApiError } = require('../utils/ApiError');

/**
 * Central account-ban truth for the whole backend.
 *
 * Every protected request, socket handshake and public profile reads ban state
 * through this module so one rule decides what "banned" means. A temporary ban
 * stops blocking at its verified expiry time; nothing else clears it.
 */

const BAN_COLUMNS = 'id, username, is_banned, ban_reason, banned_until, last_admin_action_at, session_invalid_before';

let bannedCache = { at: 0, ids: new Set() };

/** Called after an admin ban/unban so cached ID lists refresh at once. */
function markBanChanged() {
  bannedCache = { at: 0, ids: new Set() };
}

function isExpired(row) {
  if (!row?.is_banned) return false;
  if (!row.banned_until) return false;
  const until = new Date(row.banned_until).getTime();
  return Number.isFinite(until) && until <= Date.now();
}

function isActive(row) {
  return Boolean(row?.is_banned) && !isExpired(row);
}

/**
 * Older ban code also wrote session_invalid_before. A row counts as carrying
 * that legacy revocation only when both timestamps came from the same ban
 * action; a separate logout/password revocation must stay in force.
 */
function isBanSessionRevocation(row) {
  if (!row?.session_invalid_before || !row?.last_admin_action_at) return false;
  const revokedAt = new Date(row.session_invalid_before).getTime();
  const actionAt = new Date(row.last_admin_action_at).getTime();
  return Number.isFinite(revokedAt) && Number.isFinite(actionAt) && revokedAt === actionAt;
}

/**
 * Public-safe ban information. It never contains moderation notes, the acting
 * administrator, or any audit identifier.
 */
function banInfo(row) {
  if (!isActive(row)) return null;
  const until = row.banned_until ? new Date(row.banned_until) : null;
  return {
    reason: String(row.ban_reason || '').trim() || 'Repeated violation of the arena rules',
    banned_until: until ? until.toISOString() : null,
    banned_at: row.last_admin_action_at || null,
    permanent: !until
  };
}

function banError(row) {
  const info = banInfo(row);
  return new ApiError(
    403,
    'ACCOUNT_BANNED',
    'This account is banned and cannot access the arena.',
    { ban: { ...(info || {}), username: row?.username || null } }
  );
}

/** Throws the dedicated ban error when the account is under an active ban. */
function assertNotBanned(row) {
  if (isActive(row)) throw banError(row);
  return row;
}

/**
 * Clears an expired temporary ban in the database. The in-memory row is fixed
 * first so the current request is never blocked by an expired sanction.
 */
async function clearExpiredBan(row) {
  if (!isExpired(row)) return row;
  const releaseSession = isBanSessionRevocation(row);
  const update = { is_banned: false, ban_reason: null, banned_until: null, banned_by: null };
  if (releaseSession) update.session_invalid_before = null;
  const cleared = {
    ...row,
    is_banned: false,
    ban_reason: null,
    banned_until: null,
    last_admin_action_at: new Date().toISOString(),
    ...(releaseSession ? { session_invalid_before: null } : {})
  };
  admin
    .from('users')
    .update(update)
    .eq('id', row.id)
    .then(() => {})
    .catch(() => {});
  markBanChanged();
  return cleared;
}

async function getStatus(userId) {
  const id = Number(userId);
  if (!Number.isInteger(id) || id <= 0) return { banned: false };
  const { data, error } = await admin
    .from('users')
    .select(BAN_COLUMNS)
    .eq('id', id)
    .maybeSingle();
  if (error || !data) return { banned: false };
  if (isExpired(data)) {
    await clearExpiredBan(data);
    return { banned: false, username: data.username };
  }
  return { banned: isActive(data), username: data.username, ban: banInfo(data) };
}

/** IDs under an active ban. Cached briefly; used to keep ladders clean. */
async function bannedIds() {
  if (Date.now() - bannedCache.at < 30_000) return bannedCache.ids;
  const now = new Date().toISOString();
  const { data } = await admin
    .from('users')
    .select('id')
    .eq('is_banned', true)
    .or(`banned_until.is.null,banned_until.gt.${now}`)
    .limit(5000);
  bannedCache = {
    at: Date.now(),
    ids: new Set((data || []).map((row) => String(row.id)))
  };
  return bannedCache.ids;
}

module.exports = {
  BAN_COLUMNS,
  banInfo,
  banError,
  assertNotBanned,
  isBanSessionRevocation,
  clearExpiredBan,
  getStatus,
  bannedIds,
  markBanChanged
};
