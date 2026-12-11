'use strict';

const { RANK_TIERS } = require('../config/constants');

let activeTiers = RANK_TIERS.map((tier) => ({ ...tier }));

const SUB_BANDS = {
  bronze: [0, 400, 800],
  silver: [1100, 1170, 1235],
  gold: [1300, 1350, 1400, 1450],
  platinum: [1500, 1550, 1600, 1650],
  diamond: [1700, 1750, 1800, 1850]
};
const ROMAN = ['I', 'II', 'III', 'IV'];

function normalizeRankTiers(ranks) {
  if (!Array.isArray(ranks)) return RANK_TIERS.map((tier) => ({ ...tier }));
  const cleaned = ranks
    .map((rank) => ({
      title: String(rank?.title || '').trim().slice(0, 24),
      minScore: Number(rank?.minScore)
    }))
    .filter((rank) => rank.title && Number.isFinite(rank.minScore) && rank.minScore >= 0)
    .sort((a, b) => a.minScore - b.minScore)
    .slice(0, 20);
  return cleaned.length ? cleaned : RANK_TIERS.map((tier) => ({ ...tier }));
}

function setRankTiers(ranks) {
  activeTiers = normalizeRankTiers(ranks);
}

function getActiveTiers() {
  return activeTiers.map((tier) => ({ ...tier }));
}

function tierKey(title) {
  return String(title || 'bronze').toLowerCase().replace(/[^a-z]/g, '') || 'bronze';
}

/**
 * Resolve a rank title from rating points. `fallback` is used only when the
 * score is missing, so legacy rows with a stored rank still render sensibly.
 */
function rankTitleForScore(score, fallback = 'Bronze') {
  const value = Number(score);
  if (!Number.isFinite(value)) return fallback;
  let title = activeTiers[0]?.title || 'Bronze';
  for (const tier of activeTiers) {
    if (value >= tier.minScore) title = tier.title;
  }
  return title;
}

function rankDivisionForScore(score, title) {
  const value = Number(score);
  if (!Number.isFinite(value)) return '';
  const steps = SUB_BANDS[tierKey(title)];
  if (!steps) return '';
  let idx = 0;
  for (let i = 0; i < steps.length; i += 1) {
    if (value >= steps[i]) idx = i;
  }
  return ROMAN[idx] || '';
}

function rankDetailsForScore(score, fallback = 'Bronze') {
  const num = Number.isFinite(Number(score)) ? Math.max(0, Number(score)) : 0;
  let tierIndex = 0;
  for (let i = 0; i < activeTiers.length; i += 1) {
    if (num >= activeTiers[i].minScore) tierIndex = i;
  }
  const current = activeTiers[tierIndex] || { title: fallback, minScore: 0 };
  const next = activeTiers[tierIndex + 1] || null;
  const division = rankDivisionForScore(num, current.title);
  const displayName = division ? `${current.title} ${division}` : current.title;
  const span = next ? Math.max(1, next.minScore - current.minScore) : 1;
  const progressPct = next
    ? Math.max(0, Math.min(100, Math.round(((num - current.minScore) / span) * 100)))
    : 100;
  const pointsToNext = next ? Math.max(0, next.minScore - num) : 0;

  return {
    tier: tierKey(current.title),
    title: current.title,
    division,
    displayName,
    score: num,
    minScore: current.minScore,
    nextTitle: next ? next.title : null,
    nextMinScore: next ? next.minScore : null,
    pointsToNext,
    progressPct,
    isMax: !next
  };
}

module.exports = {
  rankTitleForScore,
  rankDivisionForScore,
  rankDetailsForScore,
  normalizeRankTiers,
  setRankTiers,
  getActiveTiers
};
