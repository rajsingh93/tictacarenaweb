'use strict';

const { admin, one, many, rpc } = require('../utils/db');
const { ApiError } = require('../utils/ApiError');
const { cleanText, countWords, escapeLike } = require('../utils/sanitize');
const friendService = require('./friend.service');
const userService = require('./user.service');
const settingsService = require('./settings.service');
const restrictionService = require('./restriction.service');
const { CHAT_FRIEND_COLUMNS, chatFriend, chatListEntry } = require('../utils/mappers');
const { rankTitleForScore } = require('../utils/rank');

const HISTORY_LIMIT = 50;
const WORLD_HISTORY_LIMIT = 50;
const LINK_RE = /\b(?:https?:\/\/|www\.)\S+/i;
const EDIT_WINDOW_MS = 15 * 60 * 1000;
const DELETE_FOR_EVERYONE_WINDOW_MS = 15 * 60 * 1000;
const ALLOWED_REACTIONS = ['👍', '❤️', '😂', '😮', '😢', '🔥', '🎉', '👏'];

const MESSAGE_COLUMNS =
  'id, sender_id, receiver_id, message, is_read, created_at, delivered_at, read_at, edited_at, deleted_for_everyone_at, deleted_for_sender, deleted_for_receiver, is_forwarded, reply_to_id';
const LEGACY_MESSAGE_COLUMNS = 'id, sender_id, receiver_id, message, is_read, created_at';

// The real-time columns and tables arrive in migration 023. Until that
// migration is applied the service keeps the old chat working instead of
// failing every request; the upgraded actions return a clear 503.
let realtimeSchema = null;
let schemaCheckedAt = 0;

async function hasRealtimeSchema() {
  if (realtimeSchema === true) return true;
  if (realtimeSchema === false && Date.now() - schemaCheckedAt < 60_000) return false;
  const { error } = await admin.from('chat_messages').select('delivered_at').limit(1);
  realtimeSchema = !error;
  schemaCheckedAt = Date.now();
  return realtimeSchema;
}

function upgradeRequired() {
  return new ApiError(
    503,
    'CHAT_UPGRADE_REQUIRED',
    'Real-time messaging is not active yet. Apply migration 023_realtime_messaging.sql.'
  );
}

function timeAgo(value) {
  const then = new Date(value).getTime();
  if (!Number.isFinite(then)) return '';
  const seconds = Math.max(0, Math.floor((Date.now() - then) / 1000));
  if (seconds < 60) return 'just now';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  return new Date(then).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

function validateMessage(message, maxWords = 20) {
  const clean = cleanText(message, 500);
  if (!clean) throw ApiError.badRequest('EMPTY_MESSAGE', 'Message cannot be empty');
  const limit = Math.min(Math.max(Number(maxWords) || 20, 1), 200);
  if (countWords(clean) > limit) {
    throw ApiError.badRequest('MESSAGE_TOO_LONG', `Message cannot exceed ${limit} words`);
  }
  return clean;
}

async function applyModerationPolicy(message) {
  const policy = await settingsService.moderation();
  if (policy.linkBlocking && LINK_RE.test(message)) {
    throw ApiError.badRequest('LINKS_BLOCKED', 'Links are not allowed in chat');
  }
  const banned = Array.isArray(policy.bannedWords) ? policy.bannedWords : [];
  if (banned.length) {
    const lower = message.toLowerCase();
    const hit = banned.find((word) => word && lower.includes(String(word).toLowerCase()));
    if (hit) throw ApiError.badRequest('BLOCKED_WORD', 'That message contains blocked language');
  }
  return message;
}

async function chatPolicy() {
  const [chat, moderation] = await Promise.all([
    settingsService.chat(),
    settingsService.moderation()
  ]);
  return { chat, moderation };
}

async function canMessage(sender, receiverId) {
  if (String(sender.id) === String(receiverId)) {
    throw ApiError.badRequest('CANNOT_MESSAGE_SELF', 'You cannot message yourself');
  }
  const receiver = await one(
    admin.from('users').select('id, username, is_bot').eq('id', receiverId).maybeSingle(),
    'Could not find that player'
  );
  if (!receiver) throw ApiError.notFound('USER_NOT_FOUND', 'Player not found');
  if (receiver.is_bot) throw ApiError.badRequest('CANNOT_MESSAGE_BOT', 'You cannot message the training bot');

  const blocked = await friendService.isBlocked(receiverId, sender.id);
  if (blocked) throw ApiError.forbidden('BLOCKED', 'You cannot message this player');
  if (await friendService.isBlocked(sender.id, receiverId)) {
    throw ApiError.forbidden('BLOCKED', 'Unblock this player before sending a message');
  }

  const settings = await userService.getSettings(receiverId);
  if (settings.who_can_message === 'No One' && String(receiver.id) !== String(sender.id)) {
    throw ApiError.forbidden('MESSAGES_DISABLED', 'This player does not accept messages');
  }
  if (settings.who_can_message === 'Friends Only') {
    const friends = await friendService.areFriends(sender.id, receiverId);
    if (!friends) throw ApiError.forbidden('FRIENDS_ONLY', 'You can only message friends');
  }
  return receiver;
}

function messageView(row) {
  return {
    id: row.id,
    sender_id: row.sender_id,
    receiver_id: row.receiver_id,
    message: row.message,
    is_read: Boolean(row.is_read),
    created_at: row.created_at,
    delivered_at: row.delivered_at || null,
    read_at: row.read_at || null,
    edited_at: row.edited_at || null,
    deleted_for_everyone_at: row.deleted_for_everyone_at || null,
    is_forwarded: Boolean(row.is_forwarded),
    reply_to_id: row.reply_to_id || null,
    reply: null,
    reactions: []
  };
}

function hiddenForViewer(row, viewerId) {
  const viewer = Number(viewerId);
  if (Number(row.sender_id) === viewer) return Boolean(row.deleted_for_sender);
  if (Number(row.receiver_id) === viewer) return Boolean(row.deleted_for_receiver);
  return true;
}

async function attachMessageMeta(rows, viewerId) {
  const views = rows.map(messageView);
  if (!views.length) return views;

  const replyIds = [...new Set(views.map((message) => message.reply_to_id).filter(Boolean))];
  const messageIds = views.map((message) => message.id);

  const [replies, reactions] = await Promise.all([
    replyIds.length
      ? many(
        admin
          .from('chat_messages')
          .select('id, sender_id, receiver_id, message, deleted_for_everyone_at, deleted_for_sender, deleted_for_receiver')
          .in('id', replyIds),
        'Could not load replied messages'
      ).catch(() => [])
      : [],
    many(
      admin
        .from('chat_message_reactions')
        .select('message_id, user_id, emoji')
        .in('message_id', messageIds),
      'Could not load reactions'
    ).catch(() => [])
  ]);

  const replyById = new Map(replies.map((reply) => [String(reply.id), reply]));
  for (const message of views) {
    if (message.reply_to_id) {
      const reply = replyById.get(String(message.reply_to_id));
      if (reply && !hiddenForViewer(reply, viewerId)) {
        message.reply = {
          id: reply.id,
          sender_id: reply.sender_id,
          message: reply.deleted_for_everyone_at
            ? 'This message was deleted'
            : String(reply.message || '').slice(0, 160)
        };
      }
    }
  }

  const grouped = new Map();
  for (const reaction of reactions) {
    const key = String(reaction.message_id);
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push({ user_id: reaction.user_id, emoji: reaction.emoji });
  }
  for (const message of views) {
    message.reactions = grouped.get(String(message.id)) || [];
  }
  return views;
}

async function list(user) {
  const data = await rpc('get_chat_list', { p_user_id: user.id }, 'Could not load your conversations');
  return { chats: Array.isArray(data) ? data.map(chatListEntry) : [] };
}

async function conversationSettings(userId, peerId) {
  const row = await one(
    admin
      .from('chat_conversations')
      .select('archived_at, pinned_at, muted_until, cleared_at, deleted_at')
      .eq('user_id', userId)
      .eq('peer_id', peerId)
      .maybeSingle(),
    'Could not load the conversation settings'
  ).catch(() => null);
  return row || { archived_at: null, pinned_at: null, muted_until: null, cleared_at: null, deleted_at: null };
}

async function conversation(user, friendId, { before = null } = {}) {
  const id = Number(friendId);
  if (!Number.isInteger(id) || id <= 0) throw ApiError.badRequest('INVALID_USER', 'Invalid player');

  const beforeId = before === null || before === undefined || before === ''
    ? null
    : Number(before);
  if (beforeId !== null && (!Number.isInteger(beforeId) || beforeId <= 0)) {
    throw ApiError.badRequest('INVALID_CURSOR', 'Invalid message cursor');
  }

  const friendRow = await one(
    admin.from('users').select(CHAT_FRIEND_COLUMNS).eq('id', id).maybeSingle(),
    'Could not load that player'
  );
  if (!friendRow) throw ApiError.notFound('USER_NOT_FOUND', 'Player not found');

  const friends = await friendService.areFriends(user.id, id);
  if (!friends) throw ApiError.forbidden('NOT_FRIENDS', 'You can only chat with friends');

  const schemaReady = await hasRealtimeSchema();
  const [settings, visibility] = await Promise.all([
    schemaReady ? conversationSettings(user.id, id) : Promise.resolve({ archived_at: null, pinned_at: null, muted_until: null, cleared_at: null, deleted_at: null }),
    one(
      admin.from('user_settings').select('profile_visibility').eq('user_id', id).maybeSingle(),
      'Could not load the player settings'
    ).catch(() => null)
  ]);

  let query = admin
    .from('chat_messages')
    .select(schemaReady ? MESSAGE_COLUMNS : LEGACY_MESSAGE_COLUMNS)
    .or(
      `and(sender_id.eq.${user.id},receiver_id.eq.${id}),and(sender_id.eq.${id},receiver_id.eq.${user.id})`
    );

  if (beforeId) query = query.lt('id', beforeId);
  if (settings.cleared_at) query = query.gt('created_at', settings.cleared_at);

  const rows = await many(
    query.order('id', { ascending: false }).limit(HISTORY_LIMIT + 1),
    'Could not load the conversation'
  );

  const visibleRows = schemaReady ? rows.filter((row) => !hiddenForViewer(row, user.id)) : rows;
  const hasMore = rows.length > HISTORY_LIMIT;
  const page = visibleRows.slice(0, HISTORY_LIMIT).reverse();
  const messages = schemaReady ? await attachMessageMeta(page, user.id) : page.map(messageView);

  return {
    friend: {
      ...chatFriend(friendRow),
      last_seen: visibility?.profile_visibility === 'Private' ? null : friendRow.last_seen,
      show_presence: visibility?.profile_visibility !== 'Private'
    },
    messages,
    hasMore,
    nextBefore: page.length ? page[0].id : null,
    settings: {
      archived: Boolean(settings.archived_at),
      pinned: Boolean(settings.pinned_at),
      muted: Boolean(settings.muted_until && new Date(settings.muted_until).getTime() > Date.now()),
      muted_until: settings.muted_until || null,
      cleared_at: settings.cleared_at || null
    },
    unread: messages.filter((message) => String(message.sender_id) === String(id) && !message.is_read).length
  };
}

async function validateReply(user, receiverId, replyToId) {
  if (!replyToId) return null;
  if (!(await hasRealtimeSchema())) throw upgradeRequired();
  const id = Number(replyToId);
  if (!Number.isInteger(id) || id <= 0) throw ApiError.badRequest('INVALID_REPLY', 'Invalid reply');
  const row = await one(
    admin
      .from('chat_messages')
      .select(MESSAGE_COLUMNS)
      .eq('id', id)
      .maybeSingle(),
    'Could not load the replied message'
  );
  if (!row) throw ApiError.notFound('REPLY_NOT_FOUND', 'That message no longer exists');
  const pair = [String(row.sender_id), String(row.receiver_id)];
  if (!pair.includes(String(user.id)) || !pair.includes(String(receiverId))) {
    throw ApiError.forbidden('INVALID_REPLY', 'You can only reply to this conversation');
  }
  if (row.deleted_for_everyone_at || hiddenForViewer(row, user.id)) {
    throw ApiError.badRequest('REPLY_UNAVAILABLE', 'That message cannot be replied to');
  }
  return {
    id,
    sender_id: row.sender_id,
    message: String(row.message || '').slice(0, 160)
  };
}

async function saveMessage(sender, receiverId, rawMessage, { replyToId = null, isForwarded = false } = {}) {
  await restrictionService.assertAllowed(sender.id, 'chat');
  const receiver = await canMessage(sender, receiverId);
  const policy = await chatPolicy();
  const message = await applyModerationPolicy(validateMessage(rawMessage, policy.chat.maxWords));
  const reply = await validateReply(sender, receiver.id, replyToId);
  const replyId = reply?.id || null;

  const schemaReady = await hasRealtimeSchema();
  const insert = schemaReady
    ? {
      sender_id: sender.id,
      receiver_id: receiver.id,
      message,
      reply_to_id: replyId,
      is_forwarded: Boolean(isForwarded)
    }
    : { sender_id: sender.id, receiver_id: receiver.id, message };
  const row = await one(
    admin
      .from('chat_messages')
      .insert(insert)
      .select(schemaReady ? MESSAGE_COLUMNS : LEGACY_MESSAGE_COLUMNS)
      .single(),
    'Could not send the message'
  );

  // A new message reopens a conversation the recipient deleted for themselves,
  // but it must not silently change their archive/pin choices.
  const view = messageView(row);
  if (reply) {
    view.reply = {
      id: reply.id,
      sender_id: reply.sender_id,
      message: reply.message
    };
  }
  return { row, receiver, view };
}

async function markDelivered(user, messageIds) {
  if (!(await hasRealtimeSchema())) return [];
  const ids = [...new Set((Array.isArray(messageIds) ? messageIds : [messageIds])
    .map(Number)
    .filter((id) => Number.isInteger(id) && id > 0))].slice(0, 100);
  if (!ids.length) return [];

  const rows = await many(
    admin
      .from('chat_messages')
      .update({ delivered_at: new Date().toISOString() })
      .eq('receiver_id', user.id)
      .is('delivered_at', null)
      .is('read_at', null)
      .in('id', ids)
      .select('id, sender_id, delivered_at'),
    'Could not update delivery status'
  ).catch(() => []);
  return rows;
}

async function markAllDelivered(user) {
  if (!(await hasRealtimeSchema())) return [];
  const rows = await many(
    admin
      .from('chat_messages')
      .update({ delivered_at: new Date().toISOString() })
      .eq('receiver_id', user.id)
      .is('delivered_at', null)
      .is('read_at', null)
      .select('id, sender_id, delivered_at')
      .limit(500),
    'Could not update delivery status'
  ).catch(() => []);
  return rows;
}

async function markRead(user, friendId, upToId = null) {
  const id = Number(friendId);
  if (!Number.isInteger(id) || id <= 0) throw ApiError.badRequest('INVALID_USER', 'Invalid player');

  const now = new Date().toISOString();
  if (!(await hasRealtimeSchema())) {
    const legacyRows = await many(
      admin
        .from('chat_messages')
        .update({ is_read: true })
        .eq('sender_id', id)
        .eq('receiver_id', user.id)
        .eq('is_read', false)
        .select('id, sender_id'),
      'Could not mark messages as read'
    );
    return { rows: legacyRows.map((row) => ({ ...row, read_at: now })), readAt: now };
  }
  let query = admin
    .from('chat_messages')
    .update({ is_read: true, read_at: now, delivered_at: now })
    .eq('sender_id', id)
    .eq('receiver_id', user.id)
    .eq('is_read', false)
    .eq('deleted_for_receiver', false);

  const cursor = Number(upToId);
  if (Number.isInteger(cursor) && cursor > 0) query = query.lte('id', cursor);

  const rows = await many(
    query.select('id, sender_id, read_at'),
    'Could not mark messages as read'
  );
  return { rows, readAt: now };
}

async function editMessage(user, rawId, rawMessage) {
  if (!(await hasRealtimeSchema())) throw upgradeRequired();
  const id = Number(rawId);
  if (!Number.isInteger(id) || id <= 0) throw ApiError.badRequest('INVALID_MESSAGE', 'Invalid message');

  const row = await one(
    admin.from('chat_messages').select(MESSAGE_COLUMNS).eq('id', id).maybeSingle(),
    'Could not load that message'
  );
  if (!row) throw ApiError.notFound('MESSAGE_NOT_FOUND', 'That message no longer exists');
  if (String(row.sender_id) !== String(user.id)) {
    throw ApiError.forbidden('FORBIDDEN', 'You can only edit your own messages');
  }
  if (row.deleted_for_everyone_at) {
    throw ApiError.conflict('MESSAGE_DELETED', 'That message was deleted');
  }
  if (Date.now() - new Date(row.created_at).getTime() > EDIT_WINDOW_MS) {
    throw ApiError.forbidden('EDIT_WINDOW', 'Messages can only be edited for 15 minutes');
  }

  const policy = await chatPolicy();
  const message = await applyModerationPolicy(validateMessage(rawMessage, policy.chat.maxWords));
  const updated = await one(
    admin
      .from('chat_messages')
      .update({ message, edited_at: new Date().toISOString() })
      .eq('id', id)
      .eq('sender_id', user.id)
      .select(MESSAGE_COLUMNS)
      .maybeSingle(),
    'Could not edit that message'
  );
  if (!updated) throw ApiError.notFound('MESSAGE_NOT_FOUND', 'That message no longer exists');
  return { row: updated, receiverId: updated.receiver_id, view: messageView(updated) };
}

async function deleteMessage(user, rawId, scope = 'me') {
  if (!(await hasRealtimeSchema())) throw upgradeRequired();
  const id = Number(rawId);
  if (!Number.isInteger(id) || id <= 0) throw ApiError.badRequest('INVALID_MESSAGE', 'Invalid message');

  const row = await one(
    admin.from('chat_messages').select(MESSAGE_COLUMNS).eq('id', id).maybeSingle(),
    'Could not load that message'
  );
  if (!row) throw ApiError.notFound('MESSAGE_NOT_FOUND', 'That message no longer exists');
  if (String(row.sender_id) !== String(user.id) && String(row.receiver_id) !== String(user.id)) {
    throw ApiError.forbidden('FORBIDDEN', 'You cannot change this message');
  }

  const mode = scope === 'everyone' ? 'everyone' : 'me';
  if (mode === 'everyone') {
    if (String(row.sender_id) !== String(user.id)) {
      throw ApiError.forbidden('FORBIDDEN', 'Only the sender can delete this message for everyone');
    }
    if (row.deleted_for_everyone_at) {
      return { id: row.id, sender_id: row.sender_id, receiver_id: row.receiver_id, scope: mode, already: true };
    }
    if (Date.now() - new Date(row.created_at).getTime() > DELETE_FOR_EVERYONE_WINDOW_MS) {
      throw ApiError.forbidden('DELETE_WINDOW', 'Messages can only be deleted for everyone for 15 minutes');
    }
    const updated = await one(
      admin
        .from('chat_messages')
        .update({
          message: 'This message was deleted',
          deleted_for_everyone_at: new Date().toISOString(),
          reply_to_id: null,
          edited_at: null
        })
        .eq('id', id)
        .eq('sender_id', user.id)
        .select(MESSAGE_COLUMNS)
        .maybeSingle(),
      'Could not delete that message'
    );
    if (!updated) throw ApiError.notFound('MESSAGE_NOT_FOUND', 'That message no longer exists');
    await admin.from('chat_message_reactions').delete().eq('message_id', id).then(
      (result) => result,
      () => null
    );
    return {
      id: updated.id,
      sender_id: updated.sender_id,
      receiver_id: updated.receiver_id,
      scope: mode,
      message: updated.message,
      deleted_for_everyone_at: updated.deleted_for_everyone_at
    };
  }

  const isSender = String(row.sender_id) === String(user.id);
  const patch = isSender ? { deleted_for_sender: true } : { deleted_for_receiver: true };
  await one(
    admin.from('chat_messages').update(patch).eq('id', id).select('id').maybeSingle(),
    'Could not delete that message'
  );
  return {
    id: row.id,
    sender_id: row.sender_id,
    receiver_id: row.receiver_id,
    scope: mode,
    wasUnread: isSender ? false : !row.is_read,
    peerId: isSender ? row.receiver_id : row.sender_id
  };
}

async function touchConversation(userId, friendId, patch) {
  if (!(await hasRealtimeSchema())) throw upgradeRequired();
  const id = Number(friendId);
  if (!Number.isInteger(id) || id <= 0) throw ApiError.badRequest('INVALID_USER', 'Invalid player');
  if (String(userId) === String(id)) throw ApiError.badRequest('INVALID_USER', 'Invalid player');
  const row = await one(
    admin
      .from('chat_conversations')
      .upsert({ user_id: userId, peer_id: id, ...patch }, { onConflict: 'user_id,peer_id' })
      .select('user_id, peer_id, archived_at, pinned_at, muted_until, cleared_at, deleted_at')
      .single(),
    'Could not update the conversation'
  );
  return row;
}

async function clearConversation(user, friendId) {
  const clearedAt = new Date().toISOString();
  await touchConversation(user.id, friendId, { cleared_at: clearedAt });
  return { message: 'Chat cleared', cleared_at: clearedAt };
}

async function deleteConversation(user, friendId) {
  const deletedAt = new Date().toISOString();
  await touchConversation(user.id, friendId, {
    deleted_at: deletedAt,
    archived_at: null,
    pinned_at: null
  });
  return { message: 'Conversation deleted for you', deleted_at: deletedAt };
}

async function archiveConversation(user, friendId, archived) {
  const value = archived === false ? null : new Date().toISOString();
  await touchConversation(user.id, friendId, { archived_at: value });
  return { archived: Boolean(value) };
}

async function pinConversation(user, friendId, pinned) {
  const value = pinned === false ? null : new Date().toISOString();
  await touchConversation(user.id, friendId, { pinned_at: value });
  return { pinned: Boolean(value) };
}

async function muteConversation(user, friendId, muted, until = null) {
  let value = null;
  if (muted !== false) {
    if (until) {
      const date = new Date(until);
      value = Number.isNaN(date.getTime()) ? null : date.toISOString();
    }
    if (!value) {
      // Eight hours is the default mute window; the client may send its own.
      value = new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString();
    }
  }
  await touchConversation(user.id, friendId, { muted_until: value });
  return { muted: Boolean(value), muted_until: value };
}

async function loadMessageForUser(user, rawId) {
  if (!(await hasRealtimeSchema())) throw upgradeRequired();
  const id = Number(rawId);
  if (!Number.isInteger(id) || id <= 0) throw ApiError.badRequest('INVALID_MESSAGE', 'Invalid message');
  const row = await one(
    admin.from('chat_messages').select(MESSAGE_COLUMNS).eq('id', id).maybeSingle(),
    'Could not load that message'
  );
  if (!row) throw ApiError.notFound('MESSAGE_NOT_FOUND', 'That message no longer exists');
  if (String(row.sender_id) !== String(user.id) && String(row.receiver_id) !== String(user.id)) {
    throw ApiError.forbidden('FORBIDDEN', 'You cannot access this message');
  }
  if (hiddenForViewer(row, user.id)) {
    throw ApiError.notFound('MESSAGE_NOT_FOUND', 'That message no longer exists');
  }
  return row;
}

async function addReaction(user, rawId, rawEmoji) {
  const row = await loadMessageForUser(user, rawId);
  if (row.deleted_for_everyone_at) throw ApiError.conflict('MESSAGE_DELETED', 'That message was deleted');
  const emoji = String(rawEmoji || '').trim().slice(0, 8);
  if (!ALLOWED_REACTIONS.includes(emoji)) {
    throw ApiError.badRequest('INVALID_REACTION', 'Choose a supported reaction');
  }
  await one(
    admin
      .from('chat_message_reactions')
      .upsert({ message_id: row.id, user_id: user.id, emoji }, { onConflict: 'message_id,user_id' })
      .select('message_id')
      .single(),
    'Could not save the reaction'
  );
  return { message_id: row.id, user_id: user.id, emoji, peerId: String(row.sender_id) === String(user.id) ? row.receiver_id : row.sender_id };
}

async function removeReaction(user, rawId) {
  const row = await loadMessageForUser(user, rawId);
  await admin
    .from('chat_message_reactions')
    .delete()
    .eq('message_id', row.id)
    .eq('user_id', user.id)
    .then(() => null, () => null);
  return { message_id: row.id, user_id: user.id, peerId: String(row.sender_id) === String(user.id) ? row.receiver_id : row.sender_id };
}

async function reactionsFor(messageIds) {
  if (!messageIds.length) return [];
  return many(
    admin
      .from('chat_message_reactions')
      .select('message_id, user_id, emoji')
      .in('message_id', messageIds),
    'Could not load reactions'
  ).catch(() => []);
}

async function searchMessages(user, friendId, query) {
  const id = Number(friendId);
  if (!Number.isInteger(id) || id <= 0) throw ApiError.badRequest('INVALID_USER', 'Invalid player');
  const term = cleanText(query, 80);
  if (term.length < 2) throw ApiError.badRequest('SEARCH_TOO_SHORT', 'Type at least 2 characters');

  const friends = await friendService.areFriends(user.id, id);
  if (!friends) throw ApiError.forbidden('NOT_FRIENDS', 'You can only search conversations with friends');

  const schemaReady = await hasRealtimeSchema();
  const settings = schemaReady
    ? await conversationSettings(user.id, id)
    : { cleared_at: null };
  let builder = admin
    .from('chat_messages')
    .select(schemaReady ? MESSAGE_COLUMNS : LEGACY_MESSAGE_COLUMNS)
    .or(
      `and(sender_id.eq.${user.id},receiver_id.eq.${id}),and(sender_id.eq.${id},receiver_id.eq.${user.id})`
    )
    .ilike('message', `%${escapeLike(term)}%`)
    .order('id', { ascending: false })
    .limit(40);
  if (schemaReady) builder = builder.is('deleted_for_everyone_at', null);
  if (settings.cleared_at) builder = builder.gt('created_at', settings.cleared_at);

  const rows = await many(builder, 'Could not search this conversation');
  const visible = schemaReady ? rows.filter((row) => !hiddenForViewer(row, user.id)) : rows;
  return { messages: schemaReady ? await attachMessageMeta(visible, user.id) : visible.map(messageView) };
}

async function forwardMessage(user, rawId, receiverId) {
  if (!(await hasRealtimeSchema())) throw upgradeRequired();
  const row = await loadMessageForUser(user, rawId);
  if (row.deleted_for_everyone_at) {
    throw ApiError.conflict('MESSAGE_DELETED', 'That message was deleted');
  }
  const result = await saveMessage(user, receiverId, row.message, { isForwarded: true });
  return result;
}

async function searchUsers(user, query) {
  const term = cleanText(query, 24);
  if (term.length < 2) throw ApiError.badRequest('SEARCH_TOO_SHORT', 'Type at least 2 characters');
  return userService.search(user, term);
}

async function worldHistory(limit = WORLD_HISTORY_LIMIT, before = null) {
  const safeLimit = Math.min(Math.max(Number(limit) || WORLD_HISTORY_LIMIT, 1), WORLD_HISTORY_LIMIT);
  const beforeId = Number(before);
  let query = admin
    .from('world_chat_messages')
    .select(
      'id, message, created_at, player:users!world_chat_messages_sender_id_fkey(id, username, avatar_url, avatar_emoji, level, score, rank_title)'
    );
  if (Number.isInteger(beforeId) && beforeId > 0) query = query.lt('id', beforeId);

  const rows = await many(
    query.order('id', { ascending: false }).limit(safeLimit + 1),
    'Could not load world chat'
  );

  const hasMore = rows.length > safeLimit;
  const page = rows.slice(0, safeLimit).reverse();
  return { messages: page.map(worldRow), hasMore, nextBefore: page.length ? page[0].id : null };
}

function worldRow(row) {
  const player = row.player || {};
  return {
    id: row.id,
    message: row.message,
    created_at: row.created_at,
    time: timeAgo(row.created_at),
    player: {
      id: player.id,
      username: player.username,
      avatar_url: player.avatar_url,
      avatar_emoji: player.avatar_emoji,
      level: player.level,
      score: Number(player.score) || 0,
      rank_title: rankTitleForScore(player.score, player.rank_title)
    }
  };
}

async function saveWorldMessage(sender, rawMessage) {
  const policy = await chatPolicy();
  if (!policy.chat.worldChatEnabled || !(await require('./featureFlag.service').enabled('world_chat'))) {
    throw ApiError.forbidden('WORLD_CHAT_DISABLED', 'World chat is currently disabled');
  }
  await restrictionService.assertAllowed(sender.id, 'world_chat');
  const slowSeconds = Math.max(0, Math.min(Number(policy.chat.slowModeSeconds) || 0, 3600));
  if (slowSeconds > 0) {
    const { data: last } = await admin
      .from('world_chat_messages')
      .select('created_at')
      .eq('sender_id', sender.id)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    const elapsed = last?.created_at ? Date.now() - new Date(last.created_at).getTime() : Infinity;
    if (elapsed < slowSeconds * 1000) {
      const wait = Math.max(1, Math.ceil((slowSeconds * 1000 - elapsed) / 1000));
      throw new ApiError(429, 'SLOW_MODE', `Please wait ${wait}s before sending another message`);
    }
  }
  const message = await applyModerationPolicy(validateMessage(rawMessage, policy.chat.maxWords));
  const row = await one(
    admin
      .from('world_chat_messages')
      .insert({ sender_id: sender.id, message })
      .select(
        'id, message, created_at, player:users!world_chat_messages_sender_id_fkey(id, username, avatar_url, avatar_emoji, level, score, rank_title)'
      )
      .single(),
    'Could not send the message'
  );
  return worldRow(row);
}

async function world(limit, before) {
  return worldHistory(limit, before);
}

function parseMessageId(rawId) {
  const id = Number(rawId);
  if (!Number.isInteger(id) || id <= 0) {
    throw ApiError.badRequest('INVALID_MESSAGE', 'Invalid message');
  }
  return id;
}

/** Backwards-compatible helper used by the existing REST delete route. */
async function deleteMessageLegacy(user, rawMessageId) {
  const result = await deleteMessage(user, rawMessageId, 'everyone');
  const latest = await one(
    admin
      .from('chat_messages')
      .select(MESSAGE_COLUMNS)
      .or(
        `and(sender_id.eq.${result.sender_id},receiver_id.eq.${result.receiver_id}),and(sender_id.eq.${result.receiver_id},receiver_id.eq.${result.sender_id})`
      )
      .order('id', { ascending: false })
      .limit(1)
      .maybeSingle(),
    'Could not update the conversation preview'
  );
  return {
    ...result,
    wasUnread: false,
    latestMessage: latest ? messageView(latest) : null
  };
}

/** Delete one of the caller's world chat messages. */
async function deleteWorldMessage(user, rawMessageId) {
  const messageId = parseMessageId(rawMessageId);
  const row = await one(
    admin
      .from('world_chat_messages')
      .select('id, sender_id')
      .eq('id', messageId)
      .maybeSingle(),
    'Could not load that message'
  );
  if (!row) throw ApiError.notFound('MESSAGE_NOT_FOUND', 'That message no longer exists');
  if (String(row.sender_id) !== String(user.id)) {
    throw ApiError.forbidden('FORBIDDEN', 'You can only delete your own messages');
  }

  const deleted = await one(
    admin
      .from('world_chat_messages')
      .delete()
      .eq('id', messageId)
      .eq('sender_id', user.id)
      .select('id')
      .maybeSingle(),
    'Could not delete the message'
  );
  if (!deleted) throw ApiError.notFound('MESSAGE_NOT_FOUND', 'That message no longer exists');

  return {
    id: row.id,
    sender_id: row.sender_id,
    message: 'Message deleted'
  };
}

/** Latest message in a pair, used to update inbox previews after a delete. */
async function conversationPreview(userId, peerId) {
  const schemaReady = await hasRealtimeSchema();
  const rows = await many(
    admin
      .from('chat_messages')
      .select(schemaReady ? MESSAGE_COLUMNS : LEGACY_MESSAGE_COLUMNS)
      .or(
        `and(sender_id.eq.${userId},receiver_id.eq.${peerId}),and(sender_id.eq.${peerId},receiver_id.eq.${userId})`
      )
      .order('id', { ascending: false })
      .limit(20),
    'Could not update the conversation preview'
  );
  const latest = schemaReady
    ? rows.find((row) => !row.deleted_for_everyone_at && !hiddenForViewer(row, userId))
    : rows[0];
  return latest ? messageView(latest) : null;
}

module.exports = {
  list,
  conversation,
  conversationSettings,
  saveMessage,
  markDelivered,
  markAllDelivered,
  markRead,
  editMessage,
  deleteMessage,
  deleteMessageLegacy,
  clearConversation,
  deleteConversation,
  archiveConversation,
  pinConversation,
  muteConversation,
  addReaction,
  removeReaction,
  reactionsFor,
  searchMessages,
  searchUsers,
  forwardMessage,
  conversationPreview,
  worldHistory,
  world,
  saveWorldMessage,
  deleteWorldMessage,
  validateMessage,
  applyModerationPolicy,
  worldRow,
  messageView,
  attachMessageMeta,
  ALLOWED_REACTIONS
};
