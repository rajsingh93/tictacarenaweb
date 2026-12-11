'use strict';

const express = require('express');
const asyncHandler = require('../utils/asyncHandler');
const tournaments = require('../controllers/tournament.controller');
const { requireAuth, requireFullAccount } = require('../middleware/auth');
const { numericParam } = require('../middleware/validate');

const router = express.Router();
router.use(requireAuth);

router.get('/', asyncHandler(tournaments.list));
router.get('/:id', numericParam('id'), asyncHandler(tournaments.detail));
// Guests can see tournaments but cannot enter until they upgrade.
router.post('/:id/join', requireFullAccount, numericParam('id'), asyncHandler(tournaments.join));
router.delete('/:id/join', requireFullAccount, numericParam('id'), asyncHandler(tournaments.leave));

module.exports = router;
