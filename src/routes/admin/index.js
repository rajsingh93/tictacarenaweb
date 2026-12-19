'use strict';

const express = require('express');
const { requireAuth } = require('../../middleware/auth');
const adminSecurity = require('../../services/adminSecurity.service');

const router = express.Router();

// Every admin route shares this chain: session, admin access row, per-token
// admin session. Permission checks stay on each route.
router.use(requireAuth, adminSecurity.requireAdminAccess, adminSecurity.requireAdminSession);

router.use(require('./dashboard.routes'));
router.use(require('./users.routes'));
router.use(require('./matches.routes'));
router.use(require('./tournaments.routes'));
router.use(require('./economy.routes'));
router.use(require('./moderation.routes'));
router.use(require('./content.routes'));
router.use(require('./security.routes'));
router.use(require('./system.routes'));
router.use(require('./platform.routes'));
router.use(require('./traffic.routes'));

module.exports = router;
