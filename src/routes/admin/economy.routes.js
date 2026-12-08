'use strict';

const express = require('express');
const multer = require('multer');
const env = require('../../config/env');
const asyncHandler = require('../../utils/asyncHandler');
const controller = require('../../controllers/adminPlatform.controller');
const adminSecurity = require('../../services/adminSecurity.service');
const { validate, numericParam } = require('../../middleware/validate');
const { adjustCoinsSchema, leaderboardResetSchema } = require('../../validation/adminSchemas');

const router = express.Router();
const can = adminSecurity.requirePermission;
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: env.maxUploadBytes, files: 1 } });

router.get('/economy', can('economy.view'), asyncHandler(controller.economySummary));
router.get('/economy/transactions', can('economy.view'), asyncHandler(controller.transactions));
router.get('/economy/suspicious', can('economy.view'), asyncHandler(controller.suspiciousTransactions));
router.post('/economy/adjust', can('economy.manage'), validate(adjustCoinsSchema), asyncHandler(controller.adjustCoins));
router.get('/shop', can('economy.view'), asyncHandler(controller.shopItems));
router.post('/shop', can('economy.manage'), upload.single('image'), asyncHandler(controller.createShopItem));
router.put('/shop/:id', numericParam('id'), can('economy.manage'), upload.single('image'), asyncHandler(controller.updateShopItem));
router.patch('/shop/:id', numericParam('id'), can('economy.manage'), upload.single('image'), asyncHandler(controller.updateShopItem));
router.delete('/shop/:id', numericParam('id'), can('economy.manage'), asyncHandler(controller.deleteShopItem));
router.get('/leaderboard', can('leaderboard.view'), asyncHandler(controller.ladder));
router.get('/leaderboard/snapshots', can('leaderboard.view'), asyncHandler(controller.leaderboardSnapshots));
router.post('/leaderboard/snapshot', can('leaderboard.manage'), asyncHandler(controller.createLeaderboardSnapshot));
router.post('/leaderboard/reset', can('leaderboard.manage'), validate(leaderboardResetSchema), asyncHandler(controller.resetLeaderboard));

module.exports = router;
