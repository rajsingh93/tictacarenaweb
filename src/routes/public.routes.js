'use strict';

const express = require('express');
const asyncHandler = require('../utils/asyncHandler');
const publicController = require('../controllers/public.controller');
const { optionalAuth, requireAuth, requireSupportAuth, optionalSupportAuth } = require('../middleware/auth');
const { validate } = require('../middleware/validate');
const { supportLimiter, metricsLimiter } = require('../middleware/rateLimit');
const { supportSchema, supportTicketReplySchema, notifySchema, reportSchema, clientMetricsSchema } = require('../validation/schemas');

const router = express.Router();

router.get('/config', asyncHandler(publicController.config));
router.get('/banners', asyncHandler(publicController.banners));
router.get('/stats', asyncHandler(publicController.stats));
router.post('/support', supportLimiter, optionalSupportAuth, validate(supportSchema), asyncHandler(publicController.contact));
router.post('/support/notify', supportLimiter, optionalAuth, validate(notifySchema), asyncHandler(publicController.notify));
router.get('/support/tickets', requireSupportAuth, asyncHandler(publicController.myTickets));
router.get('/support/tickets/:id', requireSupportAuth, asyncHandler(publicController.myTicket));
router.post('/support/tickets/:id/reply', supportLimiter, requireSupportAuth, validate(supportTicketReplySchema), asyncHandler(publicController.replyMyTicket));
router.post('/metrics/client', metricsLimiter, optionalAuth, validate(clientMetricsSchema), asyncHandler(publicController.clientMetrics));
router.post('/track-visit', metricsLimiter, optionalAuth, asyncHandler(publicController.trackVisit));

router.get('/cms/site', asyncHandler(publicController.cmsSite));
router.get('/cms/page/:slug', asyncHandler(publicController.cmsPage));
router.get('/cms/redirects', asyncHandler(publicController.cmsRedirects));
router.get('/sitemap.xml', asyncHandler(publicController.sitemap));
router.get('/robots.txt', asyncHandler(publicController.robots));

router.post('/reports', supportLimiter, requireAuth, validate(reportSchema), asyncHandler(publicController.report));

module.exports = router;
