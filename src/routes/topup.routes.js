'use strict';

const express = require('express');
const asyncHandler = require('../utils/asyncHandler');
const topup = require('../controllers/topup.controller');
const { requireAuth, requireFullAccount } = require('../middleware/auth');
const { validate } = require('../middleware/validate');
const { topupOrderSchema } = require('../validation/schemas');

const router = express.Router();

router.post('/webhook', asyncHandler(topup.webhook));

// Guests may browse coin packs; purchase history and checkout require a verified account.
router.use(requireAuth);
router.get('/packages', asyncHandler(topup.packages));
router.get('/orders', requireFullAccount, asyncHandler(topup.orders));
router.post('/orders', requireFullAccount, validate(topupOrderSchema), asyncHandler(topup.createOrder));

module.exports = router;
