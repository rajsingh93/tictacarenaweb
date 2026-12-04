'use strict';

const express = require('express');
const asyncHandler = require('../../utils/asyncHandler');
const controller = require('../../controllers/adminPlatform.controller');
const adminSecurity = require('../../services/adminSecurity.service');
const { validate, numericParam } = require('../../middleware/validate');
const { tournamentSchema, bracketAdvanceSchema, tournamentPayoutSchema, tournamentCancelSchema } = require('../../validation/adminSchemas');

const router = express.Router();
const can = adminSecurity.requirePermission;

router.get('/tournaments', can('tournaments.view'), asyncHandler(controller.tournaments));
router.post('/tournaments', can('tournaments.manage'), validate(tournamentSchema), asyncHandler(controller.saveTournament));
router.get('/tournaments/:id', numericParam('id'), can('tournaments.view'), asyncHandler(controller.tournamentDetail));
router.delete('/tournaments/:id', numericParam('id'), can('tournaments.manage'), asyncHandler(controller.deleteTournament));
router.post('/tournaments/:id/bracket', numericParam('id'), can('tournaments.manage'), asyncHandler(controller.generateBracket));
router.post('/tournaments/:id/bracket/advance', numericParam('id'), can('tournaments.manage'), validate(bracketAdvanceSchema), asyncHandler(controller.advanceBracket));
router.delete('/tournaments/:id/entries/:userId', numericParam('id'), numericParam('userId'), can('tournaments.manage'), asyncHandler(controller.removeEntrant));
router.post('/tournaments/:id/rewards', numericParam('id'), can('tournaments.manage'), validate(tournamentPayoutSchema), asyncHandler(controller.rewardTournament));
router.post('/tournaments/:id/cancel', numericParam('id'), can('tournaments.manage'), validate(tournamentCancelSchema), asyncHandler(controller.cancelTournament));

module.exports = router;
