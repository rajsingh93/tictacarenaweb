'use strict';

/**
 * One server-side entry point for pushing events to connected players.
 * The HTTP layer and the socket layer share this so REST mutations and
 * background jobs use the same rooms and never create competing channels.
 */
let io = null;

function setIo(instance) {
  io = instance;
}

function isReady() {
  return Boolean(io);
}

function toUser(userId, event, payload) {
  if (!io || userId === null || userId === undefined) return false;
  io.to(`user:${String(userId)}`).emit(event, payload);
  return true;
}

function toUsers(userIds, event, payload) {
  const unique = [...new Set((userIds || []).map(String).filter(Boolean))];
  unique.forEach((id) => toUser(id, event, payload));
  return unique.length;
}

function broadcast(event, payload) {
  if (!io) return false;
  io.emit(event, payload);
  return true;
}

module.exports = { setIo, isReady, toUser, toUsers, broadcast };
