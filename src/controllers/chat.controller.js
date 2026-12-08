'use strict';

const chatService = require('../services/chat.service');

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
  res.json(await chatService.markRead(req.user, req.params.friendId));
}

async function deleteMessage(req, res) {
  const result = await chatService.deleteMessage(req.user, req.params.id);
  const io = req.app.get('io');
  if (io) {
    io.to(`user:${result.sender_id}`).to(`user:${result.receiver_id}`).emit('chat:deleted', {
      id: result.id,
      sender_id: result.sender_id,
      receiver_id: result.receiver_id,
      wasUnread: result.wasUnread,
      latestMessage: result.latestMessage
    });
  }
  res.json(result);
}

async function deleteWorldMessage(req, res) {
  const result = await chatService.deleteWorldMessage(req.user, req.params.id);
  const io = req.app.get('io');
  if (io) {
    io.emit('worldchat:deleted', { id: result.id, sender_id: result.sender_id });
  }
  res.json(result);
}

module.exports = { list, worldHistory, conversation, markRead, deleteMessage, deleteWorldMessage };
