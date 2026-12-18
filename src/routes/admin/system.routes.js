'use strict';

const express = require('express');
const asyncHandler = require('../../utils/asyncHandler');
const controller = require('../../controllers/adminPlatform.controller');
const adminSecurity = require('../../services/adminSecurity.service');
const { validate, numericParam } = require('../../middleware/validate');
const { flagSchema, jobSchema, achievementSchema, retentionSchema, maintenanceSchema } = require('../../validation/adminSchemas');

const router = express.Router();
const can = adminSecurity.requirePermission;

router.get('/system', can('system.view'), asyncHandler(controller.health));
router.get('/system/metrics', can('system.view'), asyncHandler(controller.metricsSnapshot));
router.get('/system/errors', can('system.view'), asyncHandler(controller.errors));
router.get('/system/errors/:id', numericParam('id'), can('system.view'), asyncHandler(controller.errorDetail));
router.patch('/system/errors/:id', numericParam('id'), can('system.manage'), asyncHandler(controller.resolveError));
router.get('/system/performance', can('system.view'), asyncHandler(controller.performance));
router.get('/system/flags', can('system.view'), asyncHandler(controller.flags));
router.post('/system/flags', can('system.manage'), validate(flagSchema), asyncHandler(controller.saveFlag));
router.delete('/system/flags/:id', numericParam('id'), can('system.manage'), asyncHandler(controller.deleteFlag));
router.get('/system/jobs', can('system.view'), asyncHandler(controller.jobs));
router.post('/system/jobs', can('system.manage'), validate(jobSchema), asyncHandler(controller.saveJob));
router.delete('/system/jobs/:id', numericParam('id'), can('system.manage'), asyncHandler(controller.deleteJob));
router.post('/system/jobs/:id/run', numericParam('id'), can('system.manage'), asyncHandler(controller.runJob));
router.get('/system/retention', can('system.view'), asyncHandler(controller.retention));
router.put('/system/retention', can('system.manage'), validate(retentionSchema), asyncHandler(controller.saveRetention));
router.get('/system/cleanup', can('system.view'), asyncHandler(controller.cleanupOverview));
router.post('/system/cleanup/run', can('system.manage'), asyncHandler(controller.runCleanup));
router.get('/system/snapshots', can('system.view'), asyncHandler(controller.snapshots));
router.post('/system/snapshots', can('system.manage'), asyncHandler(controller.createSnapshot));
router.get('/system/tables', can('system.view'), asyncHandler(controller.tables));
router.get('/settings', can('settings.view'), asyncHandler(controller.gameSettings));
router.put('/settings/game', can('settings.manage'), asyncHandler(controller.saveGameSettings));
router.post('/settings/version', can('settings.manage'), asyncHandler(controller.saveVersion));
router.put('/settings/maintenance', can('settings.manage'), validate(maintenanceSchema), asyncHandler(controller.saveMaintenance));
router.get('/settings/achievements', can('settings.view'), asyncHandler(controller.achievements));
router.post('/settings/achievements', can('settings.manage'), validate(achievementSchema), asyncHandler(controller.saveAchievement));
router.delete('/settings/achievements/:id', numericParam('id'), can('settings.manage'), asyncHandler(controller.deleteAchievement));

module.exports = router;
