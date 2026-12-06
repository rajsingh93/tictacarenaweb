'use strict';

const { RANK_TIERS } = require('../config/constants');

let activeTiers = RANK_TIERS.map((tier) => ({ ...tier }));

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

module.exports = { rankTitleForScore, normalizeRankTiers, setRankTiers };
