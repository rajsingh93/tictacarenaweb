'use strict';

const express = require('express');
const asyncHandler = require('../../utils/asyncHandler');
const controller = require('../../controllers/adminPlatform.controller');
const adminSecurity = require('../../services/adminSecurity.service');
const { validate, numericParam } = require('../../middleware/validate');
const { campaignSchema, testNotificationSchema, templateSchema, pageSchema, seoSchema, redirectSchema, supportReplySchema, supportUpdateSchema } = require('../../validation/adminSchemas');

const router = express.Router();
const can = adminSecurity.requirePermission;

router.get('/notifications', can('notifications.view'), asyncHandler(controller.notificationOverview));
router.get('/notifications/campaigns', can('notifications.view'), asyncHandler(controller.campaigns));
router.get('/notifications/audience', can('notifications.view'), asyncHandler(controller.audience));
router.get('/notifications/history', can('notifications.view'), asyncHandler(controller.notificationHistory));
router.post('/notifications/campaigns', can('notifications.manage'), validate(campaignSchema), asyncHandler(controller.saveCampaign));
router.post('/notifications/campaigns/:id/send', numericParam('id'), can('notifications.manage'), asyncHandler(controller.sendCampaign));
router.post('/notifications/campaigns/:id/cancel', numericParam('id'), can('notifications.manage'), asyncHandler(controller.cancelCampaign));
router.delete('/notifications/campaigns/:id', numericParam('id'), can('notifications.manage'), asyncHandler(controller.deleteCampaign));
router.post('/notifications/test', can('notifications.manage'), validate(testNotificationSchema), asyncHandler(controller.testNotification));
router.get('/notifications/templates', can('notifications.view'), asyncHandler(controller.templates));
router.post('/notifications/templates', can('notifications.manage'), validate(templateSchema), asyncHandler(controller.saveTemplate));
router.delete('/notifications/templates/:id', numericParam('id'), can('notifications.manage'), asyncHandler(controller.deleteTemplate));
router.get('/cms/pages', can('cms.view'), asyncHandler(controller.pages));
router.get('/cms/pages/:id', numericParam('id'), can('cms.view'), asyncHandler(controller.pageDetail));
router.post('/cms/pages', can('cms.manage'), validate(pageSchema), asyncHandler(controller.savePage));
router.delete('/cms/pages/:id', numericParam('id'), can('cms.manage'), asyncHandler(controller.deletePage));
router.get('/cms/seo', can('cms.view'), asyncHandler(controller.seoSettings));
router.put('/cms/seo', can('cms.manage'), validate(seoSchema), asyncHandler(controller.saveSeoSettings));
router.get('/cms/redirects', can('cms.view'), asyncHandler(controller.redirects));
router.post('/cms/redirects', can('cms.manage'), validate(redirectSchema), asyncHandler(controller.saveRedirect));
router.delete('/cms/redirects/:id', numericParam('id'), can('cms.manage'), asyncHandler(controller.deleteRedirect));
router.get('/cms/sitemap', can('cms.view'), asyncHandler(controller.sitemapStats));
router.get('/cms/sitemap/preview', can('cms.view'), asyncHandler(controller.sitemapPreview));
router.get('/cms/seo/audit', can('cms.view'), asyncHandler(controller.seoAudit));
router.get('/cms/robots', can('cms.view'), asyncHandler(controller.robotsPreview));
router.get('/support', can('support.view'), asyncHandler(controller.tickets));
router.get('/support/analytics', can('support.view'), asyncHandler(controller.supportAnalytics));
router.get('/support/:id', numericParam('id'), can('support.view'), asyncHandler(controller.ticketDetail));
router.post('/support/:id/reply', numericParam('id'), can('support.manage'), validate(supportReplySchema), asyncHandler(controller.replyTicket));
router.patch('/support/:id', numericParam('id'), can('support.manage'), validate(supportUpdateSchema), asyncHandler(controller.updateTicket));

module.exports = router;
