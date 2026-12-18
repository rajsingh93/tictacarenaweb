'use strict';

const { ApiError } = require('./ApiError');

const MAX_FAILURES = 8;
const FAILURE_WINDOW_MS = 15 * 60 * 1000;
const LOCKOUT_MS = 15 * 60 * 1000;

const attempts = new Map();

function keyOf(email, ip) {
  return `${String(email || '').trim().toLowerCase()}|${ip || 'unknown'}`;
}

function prune(now) {
  for (const [key, entry] of attempts) {
    if (now - entry.last > FAILURE_WINDOW_MS && (!entry.lockedUntil || entry.lockedUntil <= now)) {
      attempts.delete(key);
    }
  }
}

function assertAllowed(key) {
  const now = Date.now();
  prune(now);
  const entry = attempts.get(key);
  if (!entry) return;
  if (!entry.lockedUntil) return;
  if (entry.lockedUntil <= now) {
    // The lockout has elapsed: drop the entry so the user gets a fresh window.
    // Otherwise count stays at MAX_FAILURES and one more typo re-locks them.
    attempts.delete(key);
    return;
  }
  const seconds = Math.max(1, Math.ceil((entry.lockedUntil - now) / 1000));
  throw ApiError.tooMany(
    'LOGIN_LOCKED',
    `Too many failed sign-in attempts for this account. Try again in ${seconds} seconds.`
  );
}

function recordFailure(key) {
  const now = Date.now();
  if (attempts.size >= 10000) {
    prune(now);
    while (attempts.size >= 10000) {
      const oldest = attempts.keys().next().value;
      if (oldest === undefined) break;
      attempts.delete(oldest);
    }
  }
  const entry = attempts.get(key) || { count: 0, last: now, lockedUntil: 0 };
  entry.count += 1;
  entry.last = now;
  if (entry.count >= MAX_FAILURES) entry.lockedUntil = now + LOCKOUT_MS;
  attempts.set(key, entry);
}

function clear(key) {
  attempts.delete(key);
}

module.exports = { keyOf, assertAllowed, recordFailure, clear, MAX_FAILURES };
