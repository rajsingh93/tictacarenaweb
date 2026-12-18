'use strict';

const xss = require('xss');

const strip = new xss.FilterXSS({
  whiteList: {},
  stripIgnoreTag: true,
  stripIgnoreTagBody: ['script', 'style']
});

function cleanText(value, maxLength) {
  if (value === null || value === undefined) return '';
  let text = strip.process(String(value)).replace(/\s+/g, ' ').trim();
  if (maxLength && text.length > maxLength) text = text.slice(0, maxLength).trim();
  return text;
}

function cleanMultiline(value, maxLength) {
  if (value === null || value === undefined) return '';
  let text = strip.process(String(value)).replace(/\r\n/g, '\n').trim();
  if (maxLength && text.length > maxLength) text = text.slice(0, maxLength).trim();
  return text;
}

function countWords(value) {
  return String(value || '').trim().split(/\s+/).filter(Boolean).length;
}

// Usernames are letters, digits, `_` and spaces only (USERNAME_RE in
// user.service.js), so anything else can never match a row. Dropping it keeps
// quotes and punctuation out of the database URL, where Cloudflare's WAF would
// otherwise answer 403 and turn a search into a 502.
function usernameSearchTerm(value, maxLength = 40) {
  return cleanText(value, maxLength).replace(/[^a-zA-Z0-9_ ]/g, '').trim();
}

function escapeLike(value) {
  return String(value ?? '').replace(/[\\%_]/g, '\\$&');
}

module.exports = { cleanText, cleanMultiline, countWords, escapeLike, usernameSearchTerm };
