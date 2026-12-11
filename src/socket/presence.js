'use strict';

const userService = require('../services/user.service');
const statsService = require('../services/stats.service');
const { admin } = require('../utils/db');
const realtime = require('./realtime');

class Presence {
  constructor() {
    this.io = null;
    this.userSockets = new Map();
  }

  attach(io) {
    this.io = io;
  }

  attachSocket(socket) {
    const key = String(socket.user.id);
    let set = this.userSockets.get(key);
    if (!set) {
      set = new Set();
      this.userSockets.set(key, set);
    }
    const first = set.size === 0;
    set.add(socket.id);
    if (first) {
      userService.setOnline(socket.user.id, true).catch(() => {});
      statsService.invalidateCache();
      this.notifyFriends(socket.user.id, true).catch(() => {});
    }
    this.broadcast();
  }

  detachSocket(socket) {
    const key = String(socket.user.id);
    const set = this.userSockets.get(key);
    if (!set) return;
    set.delete(socket.id);
    if (set.size === 0) {
      this.userSockets.delete(key);
      userService.setOnline(socket.user.id, false).catch(() => {});
      statsService.invalidateCache();
      this.notifyFriends(socket.user.id, false).catch(() => {});
    }
    this.broadcast();
  }

  disconnectUser(userId) {
    const key = String(userId);
    const socketIds = this.socketsFor(key);
    this.userSockets.delete(key);
    for (const socketId of socketIds) {
      const sock = this.io?.sockets?.sockets?.get(socketId);
      if (sock) {
        try { sock.disconnect(true); } catch (_) {}
      }
    }
    userService.setOnline(userId, false).catch(() => {});
    statsService.invalidateCache();
    this.notifyFriends(userId, false).catch(() => {});
    this.broadcast();
  }

  async notifyFriends(userId, online) {
    const id = Number(userId);
    if (!Number.isInteger(id) || id <= 0) return;

    const [friends, settings] = await Promise.all([
      admin
        .from('friends')
        .select('user_id, friend_id')
        .eq('status', 'accepted')
        .or(`user_id.eq.${id},friend_id.eq.${id}`),
      admin
        .from('user_settings')
        .select('profile_visibility')
        .eq('user_id', id)
        .maybeSingle()
    ]);

    if (friends.error) return;
    const hidden = settings?.data?.profile_visibility === 'Private';
    const lastSeen = new Date().toISOString();
    const payload = {
      userId: id,
      online: hidden ? false : online,
      hidden,
      last_seen: lastSeen
    };

    for (const row of friends.data || []) {
      const peer = Number(row.user_id) === id ? row.friend_id : row.user_id;
      if (!peer) continue;
      realtime.toUser(peer, 'presence:update', payload);
    }
  }

  isOnline(userId) {
    const set = this.userSockets.get(String(userId));
    return Boolean(set && set.size);
  }

  count() {
    return this.userSockets.size;
  }

  socketsFor(userId) {
    return [...(this.userSockets.get(String(userId)) || [])];
  }

  broadcast() {
    if (!this.io) return;
    const count = this.count();
    this.io.emit('onlineCount', count);
    this.io.emit('stats:online', { count });
  }
}

module.exports = new Presence();
