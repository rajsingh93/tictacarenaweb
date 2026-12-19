'use strict';

const express = require('express');
const asyncHandler = require('../../utils/asyncHandler');
const controller = require('../../controllers/adminTraffic.controller');
const adminSecurity = require('../../services/adminSecurity.service');

const router = express.Router();
const can = adminSecurity.requirePermission;

router.get('/traffic/visitors', can('system.view'), asyncHandler(controller.visitors));
router.get('/traffic/live', can('system.view'), asyncHandler(controller.live));
router.get('/traffic/dashboard', can('dashboard.view'), asyncHandler(controller.dashboard));

module.exports = router;
