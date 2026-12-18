'use strict';

const express = require('express');
const asyncHandler = require('../../utils/asyncHandler');
const controller = require('../../controllers/adminPlatform.controller');
const adminSecurity = require('../../services/adminSecurity.service');
const { ApiError } = require('../../utils/ApiError');
const { validate, numericParam } = require('../../middleware/validate');
const { adminRoleSchema, adminPolicySchema } = require('../../validation/adminSchemas');

const router = express.Router();
const can = adminSecurity.requirePermission;

// Staff control is super admin only. staff.view/staff.manage live on the
// super_admin role, and this guard also refuses a permission override that
// would hand them to any other role.
function superAdminOnly(req, res, next) {
  if (req.adminAccess?.role !== 'super_admin') {
    return next(ApiError.forbidden('ADMIN_PERMISSION_REQUIRED', 'Staff control is limited to super admins'));
  }
  next();
}

router.get('/security', can('security.view'), asyncHandler(controller.securityOverview));
router.get('/security/sessions', can('security.view'), asyncHandler(controller.adminSessions));
router.delete('/security/sessions/:id', can('security.manage'), asyncHandler(controller.revokeAdminSession));
router.get('/security/login-events', can('security.view'), asyncHandler(controller.loginEvents));
router.post('/security/admins/:id/role', numericParam('id'), can('users.roles'), validate(adminRoleSchema), asyncHandler(controller.assignRole));
router.patch('/security/admins/:id', numericParam('id'), can('security.manage'), validate(adminPolicySchema), asyncHandler(controller.updateAdminPolicy));
// Staff directory and staff account control. Super admin only: the staff.*
// permissions are granted to the super_admin role and to nobody else.
router.get('/staff', superAdminOnly, can('staff.view'), asyncHandler(controller.staffDirectory));
router.patch('/staff/:id', numericParam('id'), superAdminOnly, can('staff.manage'), validate(adminPolicySchema), asyncHandler(controller.updateStaff));
router.get('/staff/history', superAdminOnly, can('staff.view'), asyncHandler(controller.staffHistory));
router.get('/staff/activity', superAdminOnly, can('staff.view'), asyncHandler(controller.staffActivity));
router.post('/staff/:id/sessions/revoke', numericParam('id'), superAdminOnly, can('staff.manage'), asyncHandler(controller.revokeStaffSessions));

router.get('/security/audit', can('audit.view'), asyncHandler(controller.auditTrail));
router.get('/security/audit/actions', can('audit.view'), asyncHandler(controller.auditActions));
router.post('/security/audit/verify', can('audit.view'), asyncHandler(controller.verifyAudit));

module.exports = router;
