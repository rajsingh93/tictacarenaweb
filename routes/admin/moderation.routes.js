'use strict';

const express = require('express');
const asyncHandler = require('../../utils/asyncHandler');
const controller = require('../../controllers/adminPlatform.controller');
const adminSecurity = require('../../services/adminSecurity.service');
const { validate, numericParam } = require('../../middleware/validate');
const { restrictionSchema, reportUpdateSchema, moderationSettingsSchema } = require('../../validation/adminSchemas');

const router = express.Router();
const can = adminSecurity.requirePermission;

router.get('/moderation/chat', can('moderation.view'), asyncHandler(controller.worldChat));
router.delete('/moderation/chat/:id', numericParam('id'), can('moderation.manage'), asyncHandler(controller.deleteWorldMessage));
router.get('/moderation/reports', can('moderation.view'), asyncHandler(controller.reports));
router.patch('/moderation/reports/:id', numericParam('id'), can('moderation.manage'), validate(reportUpdateSchema), asyncHandler(controller.updateReport));
router.get('/moderation/restrictions', can('moderation.view'), asyncHandler(controller.restrictions));
router.post('/moderation/restrictions', can('moderation.manage'), validate(restrictionSchema), asyncHandler(controller.createRestriction));
router.delete('/moderation/restrictions/:id', numericParam('id'), can('moderation.manage'), asyncHandler(controller.revokeRestriction));
router.get('/moderation/settings', can('moderation.view'), asyncHandler(controller.moderationSettings));
router.put('/moderation/settings', can('moderation.manage'), validate(moderationSettingsSchema), asyncHandler(controller.saveModerationSettings));

module.exports = router;
