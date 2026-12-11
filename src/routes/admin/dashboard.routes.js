'use strict';

const express = require('express');
const asyncHandler = require('../../utils/asyncHandler');
const controller = require('../../controllers/adminPlatform.controller');
const adminSecurity = require('../../services/adminSecurity.service');

const router = express.Router();
const can = adminSecurity.requirePermission;

router.get('/overview', can('dashboard.view'), asyncHandler(controller.overview));
router.get('/analytics', can('analytics.view'), asyncHandler(controller.analytics));
router.get('/live', can('realtime.view'), asyncHandler(controller.live));
router.get('/live/operations', can('realtime.view'), asyncHandler(controller.liveOperations));
router.get('/search', can('search.use'), asyncHandler(controller.search));
router.get('/export', can('exports.run'), asyncHandler(controller.exportData));
router.post('/live/:gameId/cancel', can('matches.live'), asyncHandler(controller.cancelLive));

module.exports = router;
