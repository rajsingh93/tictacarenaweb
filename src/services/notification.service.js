'use strict';

const { admin, one, many, count, rpc } = require('../utils/db');
const { ApiError } = require('../utils/ApiError');
const { notificationView } = require('../utils/mappers');
const { cleanText, cleanMultiline, escapeLike, usernameSearchTerm } = require('../utils/sanitize');
const realtime = require('../socket/realtime');
const friendService = require('./friend.service');
const restrictionService = require('./restriction.service');

const NOTIF_COLUMNS = 'id, type, title, description, reward_coins, reward_claimed, is_read, action_data, created_at';

const toRow = notificationView;

// Lazy require avoids a load-time cycle: user.service -> friend.service -> notification.service.
function invalidateBadge(userId) {
  require('./user.service').invalidateBadgeCache(userId);
}

function invalidateAllBadges() {
  require('./user.service').invalidateAllBadgeCache();
}

function categoryFilter(query, category) {
  if (category === 'mail') return query.in('type', ['reward', 'system']);
  if (category === 'game') return query.in('type', ['friend', 'match']);
  if (['friend', 'match', 'reward', 'system'].includes(category)) return query.eq('type', category);
  return query;
}

const INBOX_LIMIT = 20;
const INBOX_MAX = 100;

async function list(userId, category, limit, offset, { withUnread = false, rewardOnly = false, slim = false } = {}) {
  const size = Math.min(Math.max(Number(limit) || INBOX_LIMIT, 1), INBOX_MAX);
  const start = Math.max(Number(offset) || 0, 0);
  const base = admin
    .from('notifications')
    .select(NOTIF_COLUMNS)
    .eq('user_id', userId)
    .is('archived_at', null)
    .order('created_at', { ascending: false })
    .order('id', { ascending: false })
    .range(start, start + size);

  // The vault only lists mail carrying a reward; filtering server-side keeps
  // plain announcements out of the page and out of the payload.
  const filtered = categoryFilter(base, category);
  const rows = await many(
    rewardOnly ? filtered.gt('reward_coins', 0) : filtered,
    'Could not load notifications'
  );
  const page = rows.slice(0, size);
  const payload = {
    notifications: page.map((row) => notificationView(row, { includeActionData: !slim })),
    hasMore: rows.length > size,
    limit: size,
    offset: start
  };
  if (withUnread) {
    let unreadQuery = admin
      .from('notifications')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', userId)
      .eq('is_read', false)
      .is('archived_at', null);
    unreadQuery = categoryFilter(unreadQuery, category);
    payload.unread = await count(unreadQuery, 'Could not count unread mail');
  }
  return payload;
}

async function unreadCount(userId, category) {
  let query = admin
    .from('notifications')
    .select('id', { count: 'exact', head: true })
    .eq('user_id', userId)
    .eq('is_read', false)
    .is('archived_at', null);
  query = categoryFilter(query, category);
  return count(query, 'Could not count notifications');
}

async function sendUserMail(sender, { recipient, subject, message } = {}) {
  if (!sender?.id) throw ApiError.unauthorized('SESSION_REQUIRED', 'Sign in to send mail');
  const term = cleanText(recipient, 80);
  const cleanSubject = cleanText(subject, 120);
  const cleanMessage = cleanMultiline(message, 1000);
  if (!term) throw ApiError.badRequest('RECIPIENT_REQUIRED', 'Enter a recipient username or player ID');
  if (!cleanSubject) throw ApiError.badRequest('SUBJECT_REQUIRED', 'Enter a subject');
  if (!cleanMessage) throw ApiError.badRequest('MESSAGE_REQUIRED', 'Write a message');

  await restrictionService.assertAllowed(sender.id, 'chat');
  let target = null;
  if (/^\d+$/.test(term)) {
    target = await one(
      admin.from('users').select('id, username, is_banned, banned_until').eq('is_bot', false).eq('id', Number(term)).maybeSingle(),
      'Could not find that player'
    );
  } else {

    const rows = await many(
      admin.from('users').select('id, username, is_banned, banned_until').eq('is_bot', false).ilike('username', escapeLike(usernameSearchTerm(term, 40))).limit(20),
      'Could not find that player'
    );
    target = rows.find(
      (row) => String(row.username || '').trim().toLowerCase() === term.toLowerCase()
    );
  }
  if (!target) throw ApiError.notFound('RECIPIENT_NOT_FOUND', 'No player matches that username or ID');
  if (String(target.id) === String(sender.id)) throw ApiError.badRequest('SELF_MAIL', 'You cannot send mail to yourself');
  if (target.is_banned && (!target.banned_until || new Date(target.banned_until).getTime() > Date.now())) {
    throw ApiError.forbidden('RECIPIENT_UNAVAILABLE', 'This player cannot receive mail');
  }
  if (await friendService.isBlocked(sender.id, target.id)) {
    throw ApiError.forbidden('BLOCKED', 'You cannot send mail to this player');
  }

  const settings = await one(
    admin.from('user_settings').select('who_can_message').eq('user_id', target.id).maybeSingle(),
    'Could not check the recipient settings'
  ).catch(() => null);
  const whoCanMessage = settings?.who_can_message || 'Friends Only';
  if (whoCanMessage === 'No One') throw ApiError.forbidden('MAIL_DISABLED', 'This player does not accept messages');
  if (whoCanMessage === 'Friends Only') {
    const friendship = await one(
      admin
        .from('friends')
        .select('id, status')
        .or(`and(user_id.eq.${sender.id},friend_id.eq.${target.id}),and(user_id.eq.${target.id},friend_id.eq.${sender.id})`)
        .eq('status', 'accepted')
        .maybeSingle(),
      'Could not check friendship'
    );
    if (!friendship) throw ApiError.forbidden('FRIENDS_ONLY_MAIL', 'This player only accepts mail from friends');
  }

  const created = await create({
    userId: target.id,
    type: 'system',
    title: `Mail from ${sender.username}: ${cleanSubject}`,
    description: cleanMessage,
    actionData: {
      kind: 'user_mail',
      senderId: sender.id,
      senderName: sender.username,
      subject: cleanSubject
    }
  });
  if (!created) throw new ApiError(502, 'MAIL_DELIVERY_FAILED', 'The mail could not be stored');
  return { message: 'Mail sent', mail: created };
}

async function create({ userId, type = 'system', title, description, actionData = null, rewardCoins = 0 }) {
  if (!userId) return null;
  const cleanTitle = cleanText(title, 120) || 'Notification';
  const cleanDescription = cleanMultiline(description, 1000);
  const { data, error } = await admin
    .from('notifications')
    .insert({
      user_id: userId,
      type: ['friend', 'match', 'reward', 'system'].includes(type) ? type : 'system',
      title: cleanTitle,
      description: cleanDescription,
      action_data: actionData,
      reward_coins: Math.max(0, Number(rewardCoins) || 0)
    })
    .select(NOTIF_COLUMNS)
    .single();
  if (error) return null;
  invalidateBadge(userId);
  const view = toRow(data);
  realtime.toUser(userId, 'notification:new', {
    notification: view,
    unread: true
  });
  return view;
}

async function createMany(userIds, payload) {
  const unique = [...new Set((userIds || []).map(Number).filter(Boolean))];
  if (!unique.length) return 0;
  const rows = unique.map((userId) => ({
    user_id: userId,
    type: ['friend', 'match', 'reward', 'system'].includes(payload.type) ? payload.type : 'system',
    title: cleanText(payload.title, 120) || 'Notification',
    description: cleanMultiline(payload.description, 1000),
    action_data: payload.actionData || null,
    reward_coins: Math.max(0, Number(payload.rewardCoins) || 0)
  }));
  const inserted = await many(
    admin.from('notifications').insert(rows).select('id'),
    'Could not deliver notifications'
  );
  unique.forEach(invalidateBadge);
  realtime.toUsers(unique, 'notifications:refresh', {});
  return inserted.length;
}

async function broadcast({ title, description, type = 'system', rewardCoins = 0, actionData = null }) {
  const sent = await rpc(
    'broadcast_notification',
    {
      p_title: cleanText(title, 120) || 'Announcement',
      p_description: cleanMultiline(description, 2000),
      p_type: ['friend', 'match', 'reward', 'system'].includes(type) ? type : 'system',
      p_reward_coins: Math.max(0, Number(rewardCoins) || 0),
      p_action_data: actionData || null
    },
    'Could not deliver the announcement'
  );
  const delivered = Number(sent) || 0;
  if (delivered > 0) {
    invalidateAllBadges();
    realtime.broadcast('notifications:refresh', { broadcast: true });
  }
  return delivered;
}

async function markRead(userId, id) {

  const row = await one(
    admin
      .from('notifications')
      .update({ is_read: true })
      .eq('id', id)
      .eq('user_id', userId)
      .eq('is_read', false)
      .select(NOTIF_COLUMNS)
      .maybeSingle(),
    'Could not mark the notification as read'
  );
  if (row) {
    invalidateBadge(userId);
    const view = toRow(row);
    realtime.toUser(userId, 'notification:updated', { id: Number(id), notification: view });
    return { message: 'Marked as read', notification: view };
  }

  const existing = await one(
    admin.from('notifications').select(NOTIF_COLUMNS).eq('id', id).eq('user_id', userId).maybeSingle(),
    'Could not load the notification'
  );
  if (!existing) throw ApiError.notFound('NOTIFICATION_NOT_FOUND', 'Notification not found');
  return { message: 'Already read', notification: toRow(existing) };
}

async function markAllRead(userId, category) {
  let query = admin
    .from('notifications')
    .update({ is_read: true })
    .eq('user_id', userId)
    .eq('is_read', false)
    .is('archived_at', null);
  if (category === 'mail') query = query.in('type', ['reward', 'system']);
  if (category === 'game') query = query.in('type', ['friend', 'match']);
  const rows = await many(query.select('id'), 'Could not mark notifications as read');
  if (rows.length) {
    invalidateBadge(userId);
    realtime.toUser(userId, 'notifications:refresh', { all: true });
  }
  return { message: 'All notifications marked as read', updated: rows.length };
}

async function remove(userId, id) {
  const existing = await one(
    admin
      .from('notifications')
      .select('id, reward_coins, reward_claimed')
      .eq('id', id)
      .eq('user_id', userId)
      .maybeSingle(),
    'Could not load the notification'
  );
  if (!existing) throw ApiError.notFound('NOTIFICATION_NOT_FOUND', 'Notification not found');
  if (Number(existing.reward_coins) > 0 && !existing.reward_claimed) {
    throw ApiError.conflict('REWARD_UNCLAIMED', 'Claim this reward before deleting the mail');
  }

  const row = await one(
    admin
      .from('notifications')
      .delete()
      .eq('id', id)
      .eq('user_id', userId)
      .select('id')
      .maybeSingle(),
    'Could not delete the notification'
  );
  if (!row) throw ApiError.notFound('NOTIFICATION_NOT_FOUND', 'Notification not found');
  invalidateBadge(userId);
  realtime.toUser(userId, 'notification:removed', { id: Number(id) });
  return { message: 'Notification deleted' };
}

async function claim(userId, id) {
  const row = await one(
    admin.from('notifications').select('id, reward_coins, reward_claimed').eq('id', id).eq('user_id', userId).maybeSingle(),
    'Could not load the notification'
  );
  if (!row) throw ApiError.notFound('NOTIFICATION_NOT_FOUND', 'Mail not found');
  if (row.reward_coins <= 0) throw ApiError.badRequest('NO_REWARD', 'This mail has no attached reward');
  if (row.reward_claimed) throw ApiError.conflict('ALREADY_CLAIMED', 'This reward has already been claimed');

  const result = await require('../utils/db').rpc(
    'claim_notification_reward',
    { p_user_id: userId, p_notification_id: Number(id) },
    'Could not claim the reward'
  );

  const coins = Number(result?.coins);
  invalidateBadge(userId);
  realtime.toUser(userId, 'notification:updated', { id: Number(id), reward_claimed: true });
  if (Number.isFinite(coins)) realtime.toUser(userId, 'economy:update', { coins });
  return {
    message: 'Reward claimed',
    ...(Number.isFinite(coins) ? { coins } : {}),
    amount: result?.amount ?? row.reward_coins
  };
}

module.exports = {
  list,
  unreadCount,
  create,
  createMany,
  sendUserMail,
  broadcast,
  markRead,
  markAllRead,
  remove,
  claim
};
