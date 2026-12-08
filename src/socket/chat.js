'use strict';

const chatService = require('../services/chat.service');
const presence = require('./presence');
const { createRateLimiter, limited } = require('./rateLimit');

let io = null;

function chatPayload(row) {
  return {
    id: row.id,
    sender_id: row.sender_id,
    receiver_id: row.receiver_id,
    message: row.message,
    created_at: row.created_at
  };
}

function sendToUser(userId, event, payload) {
  presence.socketsFor(userId).forEach((socketId) => {
    io.to(socketId).emit(event, payload);
  });
}

function setupChatHandlers(socketServer) {
  io = socketServer;

  io.on('connection', (socket) => {
    const user = socket.user;

    const chatLimiter = createRateLimiter({ minIntervalMs: 1200, windowMs: 60_000, max: 30 });
    const typingLimiter = createRateLimiter({ minIntervalMs: 900, windowMs: 60_000, max: 60 });
    const readLimiter = createRateLimiter({ minIntervalMs: 900, windowMs: 60_000, max: 60 });
    const worldHistoryLimiter = createRateLimiter({ minIntervalMs: 1500, windowMs: 60_000, max: 20 });
    const worldLimiter = createRateLimiter({ minIntervalMs: 2500, windowMs: 5 * 60_000, max: 30 });
    const deleteLimiter = createRateLimiter({ minIntervalMs: 250, windowMs: 60_000, max: 40 });

    socket.on('chat:send', async (data = {}, ack) => {
      const respond = (payload) => {
        if (typeof ack === 'function') ack(payload);
      };

      if (!chatLimiter()) {
        limited(socket, 'chat:send', 'Please wait a moment before sending another message.');
        socket.emit('chat:error', { error: 'Please wait a moment before sending another message.' });
        respond({ ok: false, error: 'Please wait a moment before sending another message.' });
        return;
      }

      try {
        const receiverId = Number(data.receiverId || data.friendId);
        if (!Number.isInteger(receiverId) || receiverId <= 0) {
          throw new Error('Choose a player to message');
        }
        const { row, receiver } = await chatService.saveMessage(user, receiverId, data.message);

        const payload = chatPayload(row);
        sendToUser(user.id, 'chat:message', payload);
        sendToUser(receiver.id, 'chat:message', payload);
        sendToUser(receiver.id, 'chat:unread', { senderId: user.id });

        respond({ ok: true, message: payload });
      } catch (error) {
        socket.emit('chat:error', { error: error.message });
        respond({ ok: false, error: error.message });
      }
    });

    socket.on('chat:typing', async (data = {}) => {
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
      if (!readLimiter()) return;
      try {
        const friendId = Number(data.friendId);
        if (!Number.isInteger(friendId) || friendId <= 0) return;
        await chatService.markRead(user, friendId);
        sendToUser(friendId, 'chat:read', { by: user.id });
      } catch (error) {
        console.warn('[socket] chat:read failed:', error.message);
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

      if (!deleteLimiter()) {
        const error = 'Please wait a moment before deleting another message.';
        limited(socket, 'chat:delete', error);
        socket.emit('chat:error', { error });
        respond({ ok: false, error });
        return;
      }

      try {
        const messageId = Number(data.messageId ?? data.id);
        const result = await chatService.deleteMessage(user, messageId);
        const payload = {
          id: result.id,
          sender_id: result.sender_id,
          receiver_id: result.receiver_id,
          wasUnread: result.wasUnread,
          latestMessage: result.latestMessage
        };
        sendToUser(result.sender_id, 'chat:deleted', payload);
        sendToUser(result.receiver_id, 'chat:deleted', payload);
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
