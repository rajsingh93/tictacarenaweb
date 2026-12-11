'use strict';

const chatService = require('../services/chat.service');
const realtime = require('../socket/realtime');

function emitDeleted(user, result) {
  const peerId = String(result.sender_id) === String(user.id) ? result.receiver_id : result.sender_id;
  chatService.conversationPreview(user.id, peerId)
    .then((latestMessage) => {
      const payload = {
        id: result.id,
        sender_id: result.sender_id,
        receiver_id: result.receiver_id,
        scope: result.scope,
        wasUnread: Boolean(result.wasUnread),
        deleted_for_everyone_at: result.deleted_for_everyone_at || null,
        latestMessage
      };
      realtime.toUser(user.id, 'chat:deleted', payload);
      if (result.scope === 'everyone') realtime.toUser(peerId, 'chat:deleted', payload);
    })
    .catch(() => {});
}

async function list(req, res) {
  res.json(await chatService.list(req.user));
}

async function worldHistory(req, res) {
  res.json(await chatService.world(req.query.limit, req.query.before));
}

async function conversation(req, res) {
  res.json(await chatService.conversation(req.user, req.params.friendId, { before: req.query.before }));
}

async function markRead(req, res) {
  const result = await chatService.markRead(req.user, req.params.friendId, req.body?.upToId || null);
  if (result.rows.length) {
    const upToId = Math.max(...result.rows.map((row) => Number(row.id)));
    realtime.toUser(Number(req.params.friendId), 'chat:read', {
      by: req.user.id,
      upToId,
      read_at: result.readAt
    });
    realtime.toUser(req.user.id, 'chat:read:sync', {
      friendId: Number(req.params.friendId),
      upToId,
      read_at: result.readAt
    });
  }
  res.json({ message: 'Messages marked as read', read_at: result.readAt, updated: result.rows.length });
}

async function delivered(req, res) {
  const rows = await chatService.markDelivered(req.user, req.body?.messageIds || req.body?.messageId);
  if (rows.length) {
    const bySender = new Map();
    for (const row of rows) {
      const key = String(row.sender_id);
      if (!bySender.has(key)) bySender.set(key, []);
      bySender.get(key).push({ id: row.id, delivered_at: row.delivered_at });
    }
    for (const [senderId, messages] of bySender) {
      realtime.toUser(senderId, 'chat:delivered', {
        by: req.user.id,
        messages,
        delivered_at: messages[0]?.delivered_at || new Date().toISOString()
      });
    }
  }
  res.json({ delivered: rows.length });
}

async function editMessage(req, res) {
  const result = await chatService.editMessage(req.user, req.params.id, req.body?.message);
  realtime.toUsers([result.receiverId, req.user.id], 'chat:edited', {
    id: result.row.id,
    sender_id: result.row.sender_id,
    receiver_id: result.row.receiver_id,
    message: result.row.message,
    edited_at: result.row.edited_at
  });
  res.json({ message: result.view, edited_at: result.row.edited_at });
}

async function deleteMessage(req, res) {
  const result = await chatService.deleteMessage(req.user, req.params.id, req.query.scope || req.body?.scope);
  emitDeleted(req.user, result);
  res.json(result);
}

async function clearConversation(req, res) {
  const result = await chatService.clearConversation(req.user, req.params.friendId);
  realtime.toUser(req.user.id, 'chat:conversation', { friendId: Number(req.params.friendId), ...result });
  res.json(result);
}

async function deleteConversation(req, res) {
  const result = await chatService.deleteConversation(req.user, req.params.friendId);
  realtime.toUser(req.user.id, 'chat:conversation', { friendId: Number(req.params.friendId), removed: true, ...result });
  res.json(result);
}

async function archiveConversation(req, res) {
  const result = await chatService.archiveConversation(req.user, req.params.friendId, req.body?.archived);
  realtime.toUser(req.user.id, 'chat:conversation', { friendId: Number(req.params.friendId), ...result });
  res.json(result);
}

async function pinConversation(req, res) {
  const result = await chatService.pinConversation(req.user, req.params.friendId, req.body?.pinned);
  realtime.toUser(req.user.id, 'chat:conversation', { friendId: Number(req.params.friendId), ...result });
  res.json(result);
}

async function muteConversation(req, res) {
  const result = await chatService.muteConversation(
    req.user,
    req.params.friendId,
    req.body?.muted,
    req.body?.until || null
  );
  realtime.toUser(req.user.id, 'chat:conversation', { friendId: Number(req.params.friendId), ...result });
  res.json(result);
}

async function react(req, res) {
  const result = await chatService.addReaction(req.user, req.params.id, req.body?.emoji);
  realtime.toUsers([result.user_id, result.peerId], 'chat:reaction', {
    messageId: Number(req.params.id),
    userId: Number(req.user.id),
    emoji: result.emoji
  });
  res.json(result);
}

async function unreact(req, res) {
  const result = await chatService.removeReaction(req.user, req.params.id);
  realtime.toUsers([result.user_id, result.peerId], 'chat:reaction', {
    messageId: Number(req.params.id),
    userId: Number(req.user.id),
    emoji: null
  });
  res.json(result);
}

async function searchMessages(req, res) {
  res.json(await chatService.searchMessages(req.user, req.params.friendId, req.query.q || ''));
}

async function searchUsers(req, res) {
  res.json(await chatService.searchUsers(req.user, req.query.q || ''));
}

async function forwardMessage(req, res) {
  const result = await chatService.forwardMessage(req.user, req.params.id, req.body?.receiverId);
  const payload = result.view;
  realtime.toUsers([req.user.id, result.receiver.id], 'chat:message', payload);
  realtime.toUser(result.receiver.id, 'chat:notify', {
    id: payload.id,
    senderId: req.user.id,
    senderName: req.user.username,
    sender: {
      id: req.user.id,
      username: req.user.username,
      avatar_url: req.user.avatar_url,
      avatar_emoji: req.user.avatar_emoji
    },
    message: payload.message,
    created_at: payload.created_at,
    receiverId: result.receiver.id
  });
  realtime.toUser(result.receiver.id, 'chat:unread', {
    senderId: req.user.id,
    senderName: req.user.username,
    preview: payload.message,
    message: payload,
    created_at: payload.created_at
  });
  res.status(201).json({ message: payload });
}

async function deleteWorldMessage(req, res) {
  const result = await chatService.deleteWorldMessage(req.user, req.params.id);
  realtime.broadcast('worldchat:deleted', { id: result.id, sender_id: result.sender_id });
  res.json(result);
}

module.exports = {
  list,
  worldHistory,
  conversation,
  markRead,
  delivered,
  editMessage,
  deleteMessage,
  clearConversation,
  deleteConversation,
  archiveConversation,
  pinConversation,
  muteConversation,
  react,
  unreact,
  searchMessages,
  searchUsers,
  forwardMessage,
  deleteWorldMessage
};
