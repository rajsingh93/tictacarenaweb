'use strict';

const { admin, many, ApiError, audit, searchTerm } = require('./_shared');
const { listUsers } = require('./users.service');
const { listMatches } = require('./matches.service');
const { listTournaments } = require('./tournaments.service');

async function globalSearch(access, query = {}) {
  const term = searchTerm(query.q, 80);
  if (term.length < 2) return { query: term, groups: [] };
  const can = (permission) => Array.isArray(access?.permissions) && access.permissions.includes(permission);
  const groups = [];

  if (can('users.view')) {
    const rows = await many(
      admin.from('users').select('id, username, email, avatar_emoji, level, is_banned').or(`username.ilike.%${term}%,email.ilike.%${term}%`).limit(6),
      'Could not search players'
    ).catch(() => []);
    if (rows.length) groups.push({ type: 'users', label: 'Players', items: rows.map((row) => ({ id: row.id, title: row.username, subtitle: row.email, badge: row.is_banned ? 'Banned' : `Level ${row.level}`, href: `#/users?user=${row.id}` })) });
  }

  if (can('matches.view')) {
    const players = await many(admin.from('users').select('id').ilike('username', `%${term}%`).limit(10), 'Could not search players').catch(() => []);
    const ids = players.map((row) => Number(row.id)).filter(Boolean);
    let rows = [];
    if (ids.length) {
      rows = await many(
        admin
          .from('matches')
          .select('id, mode, result, created_at, player1:users!matches_player1_id_fkey(username), player2:users!matches_player2_id_fkey(username)')
          .or(`player1_id.in.(${ids.join(',')}),player2_id.in.(${ids.join(',')})`)
          .order('created_at', { ascending: false })
          .limit(5),
        'Could not search matches'
      ).catch(() => []);
    }
    if (rows.length) groups.push({ type: 'matches', label: 'Matches', items: rows.map((row) => ({ id: row.id, title: `${row.player1?.username || '?'} vs ${row.player2?.username || '?'}`, subtitle: `${row.mode} · ${new Date(row.created_at).toLocaleString()}`, href: `#/matches?match=${row.id}` })) });
  }

  if (can('tournaments.view')) {
    const rows = await many(admin.from('tournaments').select('id, name, status, starts_at').ilike('name', `%${term}%`).limit(6), 'Could not search tournaments').catch(() => []);
    if (rows.length) groups.push({ type: 'tournaments', label: 'Tournaments', items: rows.map((row) => ({ id: row.id, title: row.name, subtitle: `${row.status}${row.starts_at ? ` · ${new Date(row.starts_at).toLocaleDateString()}` : ''}`, href: `#/tournaments?tournament=${row.id}` })) });
  }

  if (can('support.view')) {
    const rows = await many(
      admin
        .from('support_tickets')
        .select('id, name, email, subject, status, created_at')
        .or(`name.ilike.%${term}%,email.ilike.%${term}%,message.ilike.%${term}%`)
        .order('created_at', { ascending: false })
        .limit(6),
      'Could not search tickets'
    ).catch(() => []);
    if (rows.length) groups.push({ type: 'support', label: 'Support tickets', items: rows.map((row) => ({ id: row.id, title: row.subject || `Ticket #${row.id}`, subtitle: `${row.name} · ${row.status}`, href: `#/support?ticket=${row.id}` })) });
  }

  if (can('cms.view')) {
    const rows = await many(
      admin.from('cms_pages').select('id, slug, title, status').or(`title.ilike.%${term}%,slug.ilike.%${term}%`).limit(6),
      'Could not search pages'
    ).catch(() => []);
    if (rows.length) groups.push({ type: 'cms', label: 'Content pages', items: rows.map((row) => ({ id: row.id, title: row.title, subtitle: `/${row.slug} · ${row.status}`, href: `#/cms?page=${row.id}` })) });
  }

  if (can('matches.view')) {
    const rows = await many(
      admin.from('match_disputes').select('id, match_id, reason, status, created_at').ilike('reason', `%${term}%`).limit(5),
      'Could not search disputes'
    ).catch(() => []);
    if (rows.length) groups.push({ type: 'disputes', label: 'Disputes', items: rows.map((row) => ({ id: row.id, title: `Match #${row.match_id}`, subtitle: row.reason, href: `#/matches?dispute=${row.id}` })) });
  }

  if (can('platform.view')) {
    const incidents = await many(
      admin
        .from('platform_incidents')
        .select('id, title, status, severity')
        .or(`title.ilike.%${term}%,component.ilike.%${term}%,summary.ilike.%${term}%`)
        .order('started_at', { ascending: false })
        .limit(5),
      'Could not search incidents'
    ).catch(() => []);
    if (incidents.length) {
      groups.push({
        type: 'incidents',
        label: 'Incidents',
        items: incidents.map((row) => ({
          id: row.id,
          title: row.title,
          subtitle: `${row.severity} · ${row.status}`,
          href: `#/incidents/${row.id}`
        }))
      });
    }

    const domains = await many(
      admin
        .from('platform_domains')
        .select('id, host, label, last_status')
        .or(`host.ilike.%${term}%,label.ilike.%${term}%`)
        .limit(5),
      'Could not search monitored domains'
    ).catch(() => []);
    if (domains.length) {
      groups.push({
        type: 'domains',
        label: 'Monitored endpoints',
        items: domains.map((row) => ({
          id: row.id,
          title: row.label || row.host,
          subtitle: `${row.host} · ${row.last_status || 'unknown'}`,
          href: '#/domains'
        }))
      });
    }
  }

  return { query: term, groups };
}

async function exportData(query = {}) {
  const type = String(query.type || 'users');
  const format = query.format === 'xls' ? 'xls' : 'csv';
  const limit = Math.min(Math.max(Number(query.limit) || 5000, 1), 20000);
  let columns;
  let rows;
  let name;

  if (type === 'users') {
    const result = await listUsers({ ...query, limit: 100, page: 1 });
    let data = result.rows;
    let page = 2;
    while (data.length < limit && page <= result.pages) {
      const next = await listUsers({ ...query, limit: 100, page });
      data = data.concat(next.rows);
      page += 1;
    }
    rows = data.slice(0, limit);
    name = 'players';
    columns = [
      { key: 'id', label: 'ID' },
      { key: 'username', label: 'Username' },
      { key: 'email', label: 'Email' },
      { key: 'level', label: 'Level' },
      { key: 'rank_title', label: 'Rank' },
      { key: 'wins', label: 'Wins' },
      { key: 'losses', label: 'Losses' },
      { key: 'draws', label: 'Draws' },
      { key: 'score', label: 'Score' },
      { key: 'coins', label: 'Coins' },
      { key: 'is_verified', label: 'Verified' },
      { key: 'is_banned', label: 'Banned' },
      { key: 'created_at', label: 'Joined' }
    ];
  } else if (type === 'matches') {
    const result = await listMatches({ ...query, limit: 100, page: 1 });
    let data = result.rows;
    let page = 2;
    while (data.length < limit && page <= result.pages) {
      const next = await listMatches({ ...query, limit: 100, page });
      data = data.concat(next.rows);
      page += 1;
    }
    rows = data.slice(0, limit);
    name = 'matches';
    columns = [
      { key: 'id', label: 'Match' },
      { key: 'mode', label: 'Mode' },
      { key: 'status', label: 'Status' },
      { key: 'result', label: 'Result' },
      { label: 'Player 1', value: (row) => row.player1?.username || '' },
      { label: 'Player 2', value: (row) => row.player2?.username || '' },
      { key: 'duration_seconds', label: 'Duration (s)' },
      { key: 'created_at', label: 'Played at' }
    ];
  } else if (type === 'tournaments') {
    const result = await listTournaments({ ...query, limit: 100, page: 1 });
    let data = result.rows;
    let page = 2;
    while (data.length < limit && page <= result.pages) {
      const next = await listTournaments({ ...query, limit: 100, page });
      data = data.concat(next.rows);
      page += 1;
    }
    rows = data.slice(0, limit);
    name = 'tournaments';
    columns = [
      { key: 'id', label: 'ID' },
      { key: 'name', label: 'Name' },
      { key: 'format', label: 'Format' },
      { key: 'status', label: 'Status' },
      { key: 'entry_count', label: 'Entrants' },
      { key: 'entry_fee', label: 'Entry fee' },
      { key: 'prize_pool', label: 'Prize pool' },
      { key: 'starts_at', label: 'Starts at' }
    ];
  } else if (type === 'audit') {
    const data = await audit.list({ page: 1, limit, q: query.q, action: query.action, start: query.from, end: query.to });
    rows = data.activities;
    name = 'audit-trail';
    columns = [
      { key: 'created_at', label: 'Time' },
      { key: 'admin_username', label: 'Administrator' },
      { key: 'action', label: 'Action' },
      { key: 'target_type', label: 'Target type' },
      { key: 'target_id', label: 'Target' },
      { label: 'Details', value: (row) => (row.details ? JSON.stringify(row.details) : '') },
      { key: 'ip', label: 'IP' },
      { key: 'entry_hash', label: 'Chain hash' }
    ];
  } else if (type === 'support') {
    const rowsRaw = await many(
      admin.from('support_tickets').select('id, name, email, subject, category, priority, status, created_at, resolved_at').order('created_at', { ascending: false }).limit(limit),
      'Could not export tickets'
    );
    rows = rowsRaw;
    name = 'support-tickets';
    columns = [
      { key: 'id', label: 'Ticket' },
      { key: 'name', label: 'Player' },
      { key: 'email', label: 'Email' },
      { key: 'subject', label: 'Subject' },
      { key: 'category', label: 'Category' },
      { key: 'priority', label: 'Priority' },
      { key: 'status', label: 'Status' },
      { key: 'created_at', label: 'Created' },
      { key: 'resolved_at', label: 'Resolved' }
    ];
  } else {
    throw ApiError.badRequest('INVALID_EXPORT', 'Choose a supported export type');
  }

  const stamp = new Date().toISOString().slice(0, 10);
  const content = format === 'xls' ? toXls(name, columns, rows) : toCsv(columns, rows);
  return {
    filename: `tictacarena-${name}-${stamp}.${format}`,
    contentType: format === 'xls' ? 'application/vnd.ms-excel; charset=utf-8' : 'text/csv; charset=utf-8',
    content,
    rows: rows.length
  };
}

function csvCell(value) {
  let text = value === null || value === undefined ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value);
  // Spreadsheet apps treat a cell that starts with =, +, - or @ (or a tab or
  // carriage return) as a formula. A leading apostrophe keeps player-supplied
  // text such as ticket subjects as plain text.
  if (!/^-?\d+(\.\d+)?$/.test(text) && (/^\s*[=+\-@]/.test(text) || /^[\t\r]/.test(text))) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}

function toCsv(columns, rows) {
  return [columns.map((column) => csvCell(column.label)).join(','), ...rows.map((row) => columns.map((column) => csvCell(typeof column.value === 'function' ? column.value(row) : row[column.key])).join(','))].join('\r\n');
}

function toXls(title, columns, rows) {
  const escape = (value) => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const head = columns.map((column) => `<th>${escape(column.label)}</th>`).join('');
  const body = rows
    .map((row) => `<tr>${columns.map((column) => `<td>${escape(typeof column.value === 'function' ? column.value(row) : row[column.key])}</td>`).join('')}</tr>`)
    .join('');
  return `<html><head><meta charset="utf-8"><title>${escape(title)}</title></head><body><table border="1"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></body></html>`;
}

module.exports = {
  globalSearch,
  exportData
};
