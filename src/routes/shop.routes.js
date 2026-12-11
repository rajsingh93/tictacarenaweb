'use strict';

const express = require('express');
const asyncHandler = require('../utils/asyncHandler');
const shop = require('../controllers/shop.controller');
const { requireAuth, requireFullAccount } = require('../middleware/auth');

const router = express.Router();
// Guests may browse the shop catalog; buying, equipping, and viewing private
// inventory require a verified account.
router.use(requireAuth);

router.get('/avatars', asyncHandler(shop.items));
router.get('/items', asyncHandler(shop.items));
router.get('/owned', requireFullAccount, asyncHandler(shop.owned));
router.post('/buy/:id', requireFullAccount, asyncHandler(shop.buy));
router.post('/equip/:id', requireFullAccount, asyncHandler(shop.equip));

module.exports = router;
