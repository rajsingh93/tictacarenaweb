'use strict';

const presence = require('./presence');
const realtime = require('./realtime');
const game = require('./game');

/**
 * Realtime side of a ban. The REST layer already rejects the account; this
 * closes the live channel, ends any match in progress, and tells every open tab
 * why it is leaving.
 */
function banPayload(user, { reason, bannedUntil } = {}) {
  return {
    userId: String(user.id),
    username: user.username || null,
    reason: String(reason || '').trim() || null,
    bannedUntil: bannedUntil || null,
    permanent: !bannedUntil,
    at: new Date().toISOString()
  };
}

function enforceBan(user, options = {}) {
  if (!user?.id) return { endedGames: 0, sockets: 0 };
  const payload = banPayload(user, options);

  let endedGames = 0;
  try {
    endedGames = game.terminateUserGames(user.id, { reason: 'BANNED' });
  } catch (error) {
    console.warn('[ban] live match termination failed:', error.message);
  }

  const sockets = presence.socketsFor(user.id);
  if (!sockets.length) return { endedGames, sockets: 0 };

  realtime.toUser(user.id, 'account:banned', payload);
  // Give the packet a moment to reach the client before the transport closes.
  const timer = setTimeout(() => presence.disconnectUser(user.id), 250);
  timer.unref?.();
  return { endedGames, sockets: sockets.length };
}

function notifyUnban(user) {
  if (!user?.id) return;
  realtime.toUser(user.id, 'account:unbanned', {
    userId: String(user.id),
    at: new Date().toISOString()
  });
}

module.exports = { enforceBan, notifyUnban, banPayload };
