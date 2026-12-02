'use strict';

const express = require('express');
const asyncHandler = require('../../utils/asyncHandler');
const controller = require('../../controllers/adminPlatform.controller');
const adminSecurity = require('../../services/adminSecurity.service');
const { validate, numericParam } = require('../../middleware/validate');
const { voidMatchSchema, disputeUpdateSchema } = require('../../validation/adminSchemas');

const router = express.Router();
const can = adminSecurity.requirePermission;

router.get('/matches', can('matches.view'), asyncHandler(controller.matches));
router.get('/matches/suspicious', can('matches.view'), asyncHandler(controller.suspiciousMatches));
router.get('/matches/:id', numericParam('id'), can('matches.view'), asyncHandler(controller.matchDetail));
router.post('/matches/:id/void', numericParam('id'), can('matches.manage'), validate(voidMatchSchema), asyncHandler(controller.voidMatch));
router.get('/disputes', can('matches.view'), asyncHandler(controller.disputes));
router.patch('/disputes/:id', numericParam('id'), can('matches.manage'), validate(disputeUpdateSchema), asyncHandler(controller.resolveDispute));

module.exports = router;
