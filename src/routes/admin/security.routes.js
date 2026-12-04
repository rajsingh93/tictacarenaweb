'use strict';

const express = require('express');
const asyncHandler = require('../../utils/asyncHandler');
const controller = require('../../controllers/adminPlatform.controller');
const adminSecurity = require('../../services/adminSecurity.service');
const { validate, numericParam } = require('../../middleware/validate');
const { adminRoleSchema, adminPolicySchema } = require('../../validation/adminSchemas');

const router = express.Router();
const can = adminSecurity.requirePermission;

router.get('/security', can('security.view'), asyncHandler(controller.securityOverview));
router.get('/security/sessions', can('security.view'), asyncHandler(controller.adminSessions));
router.delete('/security/sessions/:id', can('security.manage'), asyncHandler(controller.revokeAdminSession));
router.get('/security/login-events', can('security.view'), asyncHandler(controller.loginEvents));
router.post('/security/admins/:id/role', numericParam('id'), can('users.roles'), validate(adminRoleSchema), asyncHandler(controller.assignRole));
router.patch('/security/admins/:id', numericParam('id'), can('security.manage'), validate(adminPolicySchema), asyncHandler(controller.updateAdminPolicy));
router.get('/security/audit', can('audit.view'), asyncHandler(controller.auditTrail));
router.get('/security/audit/actions', can('audit.view'), asyncHandler(controller.auditActions));
router.post('/security/audit/verify', can('audit.view'), asyncHandler(controller.verifyAudit));

module.exports = router;
