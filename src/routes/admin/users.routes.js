'use strict';

const express = require('express');
const asyncHandler = require('../../utils/asyncHandler');
const controller = require('../../controllers/adminPlatform.controller');
const adminSecurity = require('../../services/adminSecurity.service');
const { validate, numericParam } = require('../../middleware/validate');
const { adminRoleSchema, bulkUserSchema, userUpdateSchema, banSchema, verificationSchema } = require('../../validation/adminSchemas');

const router = express.Router();
const can = adminSecurity.requirePermission;

router.get('/users', can('users.view'), asyncHandler(controller.users));
router.get('/users/counts', can('users.view'), asyncHandler(controller.userCounts));
router.post('/users/bulk', can('bulk.run'), validate(bulkUserSchema), asyncHandler(controller.bulkUsers));
router.get('/users/:id', numericParam('id'), can('users.view'), asyncHandler(controller.userDetail));
router.patch('/users/:id', numericParam('id'), can('users.manage'), validate(userUpdateSchema), asyncHandler(controller.updateUser));
router.post('/users/:id/ban', numericParam('id'), can('users.ban'), validate(banSchema), asyncHandler(controller.banUser));
router.post('/users/:id/verification', numericParam('id'), can('users.manage'), validate(verificationSchema), asyncHandler(controller.verifyUser));
router.post('/users/:id/role', numericParam('id'), can('users.roles'), validate(adminRoleSchema), asyncHandler(controller.userRole));
router.get('/users/:id/sessions', numericParam('id'), can('users.sessions'), asyncHandler(controller.userSessions));
router.post('/users/:id/sessions/revoke', numericParam('id'), can('users.sessions'), asyncHandler(controller.revokeUserSessions));

module.exports = router;
