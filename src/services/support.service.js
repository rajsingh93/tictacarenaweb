'use strict';

const { admin, one, many } = require('../utils/db');
const { isPlaceholderEmail } = require('../middleware/auth');
const { cleanText, cleanMultiline } = require('../utils/sanitize');
const { ApiError } = require('../utils/ApiError');

const CATEGORIES = new Set(['general', 'technical', 'payment', 'account', 'fair_play', 'other']);

async function create(user, input) {
  const category = CATEGORIES.has(input.category) ? input.category : 'general';
  const message = cleanMultiline(input.message, 5000);
  const subject = cleanText(input.subject, 160) || cleanText(message, 80) || 'Player support request';
  // A signed-in account always replies on its verified email. Guests carry a
  // placeholder address, so the typed email is used for them and for the
  // public contact form.
  const accountEmail =
    user?.email && !isPlaceholderEmail(user.email) ? String(user.email).trim().toLowerCase() : '';
  const replyEmail = accountEmail || String(input.email || '').trim().toLowerCase();
  if (!replyEmail) {
    throw ApiError.badRequest('EMAIL_REQUIRED', 'Enter an email address so we can reply');
  }
  const row = await one(
    admin
      .from('support_tickets')
      .insert({
        user_id: user?.id || null,
        name: cleanText(input.name, 80) || user?.username || 'Player',
        email: replyEmail,
        subject,
        category,
        message
      })
      .select('id, status, subject, category, created_at')
      .single(),
    'Could not submit your message'
  );
  return {
    message: "Message sent! We'll reply within 4 hours.",
    ticket: row
  };
}

const PLAYER_TICKET_COLUMNS =
  'id, subject, category, status, message, resolution_note, created_at';
const PLAYER_TICKET_LIST_COLUMNS = 'id, subject, category, status, created_at';

function ticketSummary(ticket) {
  // The list renders a one-line subject; the full message belongs to the
  // detail request (a single thread), not to every row in the inbox.
  return {
    id: ticket.id,
    subject: ticket.subject || 'Support request',
    category: ticket.category,
    status: ticket.status,
    created_at: ticket.created_at
  };
}

async function listMine(user, { limit = 50 } = {}) {
  const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 100);
  const tickets = await many(
    admin
      .from('support_tickets')
      .select(PLAYER_TICKET_LIST_COLUMNS)
      .eq('user_id', user.id)
      .order('created_at', { ascending: false })
      .limit(safeLimit),
    'Could not load your support requests'
  );
  return { tickets: tickets.map(ticketSummary) };
}

async function detailMine(user, id) {
  const ticketId = Number(id);
  if (!Number.isInteger(ticketId) || ticketId <= 0) {
    throw ApiError.badRequest('INVALID_TICKET', 'Invalid support request');
  }
  const ticket = await one(
    admin
      .from('support_tickets')
      .select(PLAYER_TICKET_COLUMNS)
      .eq('id', ticketId)
      .eq('user_id', user.id)
      .maybeSingle(),
    'Could not load that support request'
  );
  if (!ticket) throw ApiError.notFound('TICKET_NOT_FOUND', 'Support request not found');

  const replies = await many(
    admin
      .from('support_ticket_replies')
      .select('id, author_type, message, created_at')
      .eq('ticket_id', ticketId)
      .eq('is_internal', false)
      .order('created_at', { ascending: true }),
    'Could not load the conversation'
  );
  return { ticket, replies };
}

async function replyMine(user, id, { message } = {}) {
  const ticketId = Number(id);
  if (!Number.isInteger(ticketId) || ticketId <= 0) {
    throw ApiError.badRequest('INVALID_TICKET', 'Invalid support request');
  }
  const text = cleanMultiline(message, 5000);
  if (text.length < 2) throw ApiError.badRequest('EMPTY_REPLY', 'Write a reply first');

  const ticket = await one(
    admin
      .from('support_tickets')
      .select('id, user_id, status')
      .eq('id', ticketId)
      .eq('user_id', user.id)
      .maybeSingle(),
    'Could not load that support request'
  );
  if (!ticket) throw ApiError.notFound('TICKET_NOT_FOUND', 'Support request not found');
  if (ticket.status === 'closed') {
    throw ApiError.badRequest('TICKET_CLOSED', 'This request is closed. Open a new request to continue.');
  }

  const row = await one(
    admin
      .from('support_ticket_replies')
      .insert({
        ticket_id: ticketId,
        author_id: user.id,
        author_type: 'player',
        message: text,
        is_internal: false
      })
      .select('id, author_type, message, created_at')
      .single(),
    'Could not send your reply'
  );

  await one(
    admin
      .from('support_tickets')
      .update({ status: 'open', last_reply_at: new Date().toISOString(), resolved_at: null })
      .eq('id', ticketId)
      .select('id')
      .single(),
    'Could not update your support request'
  );

  return { message: 'Reply sent', reply: row };
}

async function notify(user, input) {
  const typedEmail = String(input.email || '').trim().toLowerCase();
  const accountEmail =
    user?.email && !isPlaceholderEmail(user.email) ? String(user.email).trim().toLowerCase() : '';
  const email = typedEmail || accountEmail;
  const name = cleanText(input.name, 80) || user?.username || 'Player';
  if (!email) {
    throw ApiError.badRequest('EMAIL_REQUIRED', 'Enter an email address so we can notify you');
  }
  const existing = await one(
    admin
      .from('support_tickets')
      .select('id')
      .eq('email', String(email).toLowerCase())
      .eq('status', 'open')
      .ilike('message', '%maintenance%')
      .gte('created_at', new Date(Date.now() - 6 * 60 * 60 * 1000).toISOString())
      .limit(1)
      .maybeSingle(),
    'Could not check your notification request'
  );
  if (existing) return { message: "You're already on the list. We'll let you know!", ticket: existing };

  const ticket = await one(
    admin
      .from('support_tickets')
      .insert({
        user_id: user?.id || null,
        name,
        email: String(email).trim().toLowerCase(),
        message: 'Notify me when maintenance is finished.'
      })
      .select('id, status, created_at')
      .single(),
    'Could not save your request'
  );
  return { message: "We'll notify you when we're back online!", ticket };
}

const TICKET_COLUMNS = 'id, name, email, message, status, created_at';

async function list({ status, limit = 50 } = {}) {
  let query = admin
    .from('support_tickets')
    .select(TICKET_COLUMNS)
    .order('created_at', { ascending: false })
    .limit(Math.min(Math.max(Number(limit) || 50, 1), 200));
  if (status) query = query.eq('status', status);
  return { tickets: await many(query, 'Could not load support tickets') };
}

module.exports = { create, notify, list, listMine, detailMine, replyMine };
