'use strict';

const express = require('express');
const asyncHandler = require('../utils/asyncHandler');
const notifications = require('../controllers/notification.controller');
const { validate, numericParam } = require('../middleware/validate');
const { userMailSchema } = require('../validation/schemas');
const { requireAuth, requireFullAccount } = require('../middleware/auth');

const router = express.Router();
router.use(requireAuth);

router.get('/', asyncHandler(notifications.list));
router.get('/unread', asyncHandler(notifications.unread));
router.put('/read-all', asyncHandler(notifications.readAll));
router.post('/send', requireFullAccount, validate(userMailSchema), asyncHandler(notifications.sendMail));
router.put('/:id/read', numericParam('id'), asyncHandler(notifications.read));
// Coin rewards are permanent-account features.
router.post('/:id/claim', requireFullAccount, numericParam('id'), asyncHandler(notifications.claim));
router.delete('/:id', numericParam('id'), asyncHandler(notifications.remove));

module.exports = router;
