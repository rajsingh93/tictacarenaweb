'use strict';

const chatService = require('../services/chat.service');
const restrictionService = require('../services/restriction.service');
const presence = require('./presence');
const realtime = require('./realtime');
const { createRateLimiter, limited } = require('./rateLimit');

let io = null;

function sendToUser(userId, event, payload) {
  presence.socketsFor(userId).forEach((socketId) => {
    io.to(socketId).emit(event, payload);
  });
}

function guestBlocked(socket, event) {
  if (!socket.user?.is_anonymous) return false;
  socket.emit(event, { error: 'Create a free account to use private chat.' });
  return true;
}

async function deliverPending(user) {
  try {
    const rows = await chatService.markAllDelivered(user);
    if (!rows.length) return;
    const bySender = new Map();
    for (const row of rows) {
      const key = String(row.sender_id);
      if (!bySender.has(key)) bySender.set(key, []);
      bySender.get(key).push({ id: row.id, delivered_at: row.delivered_at });
    }
    for (const [senderId, messages] of bySender) {
      realtime.toUser(senderId, 'chat:delivered', {
        by: user.id,
        messages,
        delivered_at: messages[0]?.delivered_at || new Date().toISOString()
      });
    }
  } catch (error) {
    console.warn('[socket] pending delivery update failed:', error.message);
  }
}

function setupChatHandlers(socketServer) {
  io = socketServer;

  io.on('connection', (socket) => {
    const user = socket.user;

    // The device is now online: anything waiting in the inbox is delivered to
    // this session. Read receipts are still driven by visible messages only.
    if (!user.is_anonymous) deliverPending(user);

    const chatLimiter = createRateLimiter({ minIntervalMs: 1200, windowMs: 60_000, max: 30 });
    const typingLimiter = createRateLimiter({ minIntervalMs: 900, windowMs: 60_000, max: 60 });
    const readLimiter = createRateLimiter({ minIntervalMs: 500, windowMs: 60_000, max: 120 });
    const worldHistoryLimiter = createRateLimiter({ minIntervalMs: 1500, windowMs: 60_000, max: 20 });
    const worldLimiter = createRateLimiter({ minIntervalMs: 2500, windowMs: 5 * 60_000, max: 30 });
    const deleteLimiter = createRateLimiter({ minIntervalMs: 250, windowMs: 60_000, max: 40 });

    socket.emit('chat:ready', { serverTime: new Date().toISOString() });

    socket.on('chat:send', async (data = {}, ack) => {
      const respond = (payload) => {
        if (typeof ack === 'function') ack(payload);
      };

      if (guestBlocked(socket, 'chat:error')) {
        respond({ ok: false, error: 'Create a free account to use private chat.' });
        return;
      }

      if (!chatLimiter()) {
        const error = 'Please wait a moment before sending another message.';
        limited(socket, 'chat:send', error);
        socket.emit('chat:error', { error });
        respond({ ok: false, error });
        return;
      }

      try {
        const receiverId = Number(data.receiverId || data.friendId);
        if (!Number.isInteger(receiverId) || receiverId <= 0) {
          throw new Error('Choose a player to message');
        }
        const { receiver, view } = await chatService.saveMessage(user, receiverId, data.message, {
          replyToId: data.replyToId || data.reply_to_id || null
        });

        const payload = view;
        // Every signed-in device of both participants receives the message so
        // their inbox and open conversation stay in sync.
        sendToUser(user.id, 'chat:message', payload);
        sendToUser(receiver.id, 'chat:message', payload);

        const notify = {
          id: payload.id,
          senderId: user.id,
          senderName: user.username,
          sender: {
            id: user.id,
            username: user.username,
            avatar_url: user.avatar_url,
            avatar_emoji: user.avatar_emoji
          },
          message: payload.message,
          created_at: payload.created_at,
          receiverId: receiver.id
        };
        sendToUser(receiver.id, 'chat:notify', notify);
        sendToUser(receiver.id, 'chat:unread', {
          senderId: user.id,
          senderName: user.username,
          preview: payload.message,
          message: payload,
          created_at: payload.created_at
        });

        respond({ ok: true, message: payload });
      } catch (error) {
        socket.emit('chat:error', { error: error.message });
        respond({ ok: false, error: error.message });
      }
    });

    socket.on('chat:delivered', async (data = {}) => {
      if (user.is_anonymous) return;
      if (!readLimiter()) return;
      try {
        const ids = Array.isArray(data.messageIds)
          ? data.messageIds
          : [data.messageId ?? data.id];
        const rows = await chatService.markDelivered(user, ids);
        if (!rows.length) return;
        const bySender = new Map();
        for (const row of rows) {
          const key = String(row.sender_id);
          if (!bySender.has(key)) bySender.set(key, []);
          bySender.get(key).push({ id: row.id, delivered_at: row.delivered_at });
        }
        for (const [senderId, messages] of bySender) {
          realtime.toUser(senderId, 'chat:delivered', {
            by: user.id,
            messages,
            delivered_at: messages[0]?.delivered_at || new Date().toISOString()
          });
        }
      } catch (error) {
        console.warn('[socket] chat:delivered failed:', error.message);
      }
    });

    socket.on('chat:typing', async (data = {}) => {
      if (guestBlocked(socket, 'chat:error')) return;
      if (!typingLimiter()) return;
      const receiverId = Number(data.receiverId || data.friendId);
      if (!Number.isInteger(receiverId) || receiverId <= 0 || receiverId === Number(user.id)) return;
      try {
        await chatService.canMessage(user, receiverId);
        sendToUser(receiverId, 'chat:typing', {
          senderId: user.id,
          isTyping: Boolean(data.isTyping)
        });
      } catch (_) {
        // Silently ignore unauthorized typing pings.
      }
    });

    socket.on('chat:read', async (data = {}) => {
      if (guestBlocked(socket, 'chat:error')) return;
      if (!readLimiter()) return;
      try {
        const friendId = Number(data.friendId);
        if (!Number.isInteger(friendId) || friendId <= 0) return;
        const result = await chatService.markRead(user, friendId, data.upToId || data.messageId || null);
        if (!result.rows.length) return;
        realtime.toUser(friendId, 'chat:read', {
          by: user.id,
          upToId: Math.max(...result.rows.map((row) => Number(row.id))),
          read_at: result.readAt
        });
        // All of this user's tabs update their unread badge immediately.
        sendToUser(user.id, 'chat:read:sync', {
          friendId,
          upToId: Math.max(...result.rows.map((row) => Number(row.id))),
          read_at: result.readAt
        });
      } catch (error) {
        console.warn('[socket] chat:read failed:', error.message);
      }
    });

    socket.on('chat:markAllRead', async () => {
      if (guestBlocked(socket, 'chat:error')) return;
      try {
        const data = await chatService.list(user);
        await Promise.all(
          (data.chats || [])
            .filter((chat) => Number(chat.unread_count) > 0)
            .map((chat) => chatService.markRead(user, chat.id))
        );
        socket.emit('chat:read:sync', { all: true, read_at: new Date().toISOString() });
      } catch (error) {
        socket.emit('chat:error', { error: error.message });
      }
    });

    socket.on('worldchat:history', async (data = {}) => {
      if (!worldHistoryLimiter()) return;
      try {
        const page = await chatService.worldHistory(50, data?.before);
        socket.emit('worldchat:history', page.messages);
      } catch (error) {
        socket.emit('worldchat:history', []);
      }
    });

    socket.on('worldchat:send', async (data = {}) => {
      if (!worldLimiter()) {
        socket.emit('worldchat:error', { error: 'Please wait a moment before sending another message.' });
        return;
      }
      try {
        const message = await chatService.saveWorldMessage(user, data.message);
        io.emit('worldchat:message', message);
      } catch (error) {
        socket.emit('worldchat:error', { error: error.message });
      }
    });

    socket.on('chat:delete', async (data = {}, ack) => {
      const respond = (payload) => {
        if (typeof ack === 'function') ack(payload);
      };

      if (guestBlocked(socket, 'chat:error')) {
        respond({ ok: false, error: 'Create a free account to use private chat.' });
        return;
      }

      if (!deleteLimiter()) {
        const error = 'Please wait a moment before deleting another message.';
        limited(socket, 'chat:delete', error);
        socket.emit('chat:error', { error });
        respond({ ok: false, error });
        return;
      }

      try {
        const messageId = Number(data.messageId ?? data.id);
        const result = await chatService.deleteMessage(user, messageId, data.scope === 'everyone' ? 'everyone' : 'me');
        const peerId = String(result.sender_id) === String(user.id) ? result.receiver_id : result.sender_id;
        const latestMessage = await chatService.conversationPreview(user.id, peerId);
        const payload = {
          id: result.id,
          sender_id: result.sender_id,
          receiver_id: result.receiver_id,
          scope: result.scope,
          wasUnread: result.wasUnread || false,
          latestMessage,
          deleted_for_everyone_at: result.deleted_for_everyone_at || null
        };
        sendToUser(user.id, 'chat:deleted', payload);
        if (result.scope === 'everyone') {
          sendToUser(result.receiver_id, 'chat:deleted', payload);
          sendToUser(result.sender_id, 'chat:deleted', payload);
        }
        respond({ ok: true, ...payload });
      } catch (error) {
        socket.emit('chat:error', { error: error.message });
        respond({ ok: false, error: error.message });
      }
    });

    socket.on('worldchat:delete', async (data = {}, ack) => {
      const respond = (payload) => {
        if (typeof ack === 'function') ack(payload);
      };

      if (!deleteLimiter()) {
        const error = 'Please wait a moment before deleting another message.';
        socket.emit('worldchat:error', { error });
        respond({ ok: false, error });
        return;
      }

      try {
        const messageId = Number(data.messageId ?? data.id);
        const result = await chatService.deleteWorldMessage(user, messageId);
        const payload = { id: result.id, sender_id: result.sender_id };
        io.emit('worldchat:deleted', payload);
        respond({ ok: true, ...payload });
      } catch (error) {
        socket.emit('worldchat:error', { error: error.message });
        respond({ ok: false, error: error.message });
      }
    });
  });
}

module.exports = { setupChatHandlers };
