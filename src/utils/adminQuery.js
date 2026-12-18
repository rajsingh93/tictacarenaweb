'use strict';

const { ApiError } = require('./ApiError');
const { cleanText, escapeLike } = require('./sanitize');

const MAX_PAGE = 100;

function toId(value, label = 'identifier') {
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) throw ApiError.badRequest('INVALID_ID', `Choose a valid ${label}`);
  return id;
}

function listParams(query = {}, fallback = 25) {
  const limit = Math.min(Math.max(Number(query.limit) || fallback, 1), MAX_PAGE);
  const page = Math.min(Math.max(Number(query.page) || 1, 1), 100000);
  return { limit, page, from: (page - 1) * limit, to: page * limit - 1 };
}

/**
 * Free text for a search or an `or()` filter. `cleanText` strips HTML and the
 * `,` `.` `(` `)` `:` syntax that `or()` reads, and this escapes LIKE wildcards,
 * so a search term can never add filters of its own.
 */
function searchTerm(value, max = 60) {
  return escapeLike(cleanText(value, max).replace(/[(),%*\\]/g, '').trim());
}

function dateRange(query = {}) {
  const from = query.from ? new Date(query.from) : null;
  const to = query.to ? new Date(query.to) : null;
  if (from && Number.isNaN(from.getTime())) throw ApiError.badRequest('INVALID_DATE', 'Enter a valid start date');
  if (to && Number.isNaN(to.getTime())) throw ApiError.badRequest('INVALID_DATE', 'Enter a valid end date');
  return {
    from: from ? from.toISOString() : null,
    to: to ? new Date(to.getTime() + 86400000 - 1).toISOString() : null
  };
}

function pageResult(rows, total, params) {
  return {
    rows,
    total: Number(total) || 0,
    page: params.page,
    limit: params.limit,
    pages: Math.max(1, Math.ceil((Number(total) || 0) / params.limit))
  };
}

async function notify(userId, payload) {
  try {
    await require('../services/notification.service').create({ userId, ...payload });
  } catch (_) {
    // Non-critical notifications never fail the parent admin operation.
  }
}

module.exports = {
  MAX_PAGE,
  toId,
  listParams,
  searchTerm,
  dateRange,
  pageResult,
  notify
};
