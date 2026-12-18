'use strict';

const express = require('express');
const asyncHandler = require('../../utils/asyncHandler');
const controller = require('../../controllers/adminPlatformOps.controller');
const adminSecurity = require('../../services/adminSecurity.service');
const { validate, numericParam } = require('../../middleware/validate');
const {
  monitoredDomainSchema,
  alertRuleSchema,
  alertEventUpdateSchema,
  incidentSchema,
  incidentUpdateSchema,
  backupSchema
} = require('../../validation/adminSchemas');

const router = express.Router();
const can = adminSecurity.requirePermission;

// Platform summary & on-demand monitor
router.get('/platform/summary', can('platform.view'), asyncHandler(controller.summary));
router.post('/platform/monitor/run', can('platform.manage'), asyncHandler(controller.runMonitor));

// Domains, DNS & TLS monitoring
router.get('/platform/domains', can('platform.view'), asyncHandler(controller.domains));
router.post('/platform/domains', can('platform.manage'), validate(monitoredDomainSchema), asyncHandler(controller.createDomain));
router.post('/platform/domains/check-all', can('platform.manage'), asyncHandler(controller.checkAllDomains));
router.get('/platform/domains/:id/checks', numericParam('id'), can('platform.view'), asyncHandler(controller.domainChecks));
router.post('/platform/domains/:id/check', numericParam('id'), can('platform.manage'), asyncHandler(controller.checkDomain));
router.delete('/platform/domains/:id', numericParam('id'), can('platform.manage'), asyncHandler(controller.deleteDomain));

// Integration monitoring
router.get('/platform/integrations', can('platform.view'), asyncHandler(controller.integrations));
router.post('/platform/integrations/check', can('platform.manage'), asyncHandler(controller.checkIntegrations));

// Automated alert rules & events
router.get('/platform/alerts', can('platform.view'), asyncHandler(controller.alerts));
router.post('/platform/alerts/rules', can('platform.manage'), validate(alertRuleSchema), asyncHandler(controller.saveAlertRule));
router.delete('/platform/alerts/rules/:id', numericParam('id'), can('platform.manage'), asyncHandler(controller.deleteAlertRule));
router.post('/platform/alerts/evaluate', can('platform.manage'), asyncHandler(controller.evaluateAlerts));
router.patch('/platform/alerts/events/:id', numericParam('id'), can('platform.manage'), validate(alertEventUpdateSchema), asyncHandler(controller.updateAlertEvent));

// Incident management
router.get('/platform/incidents', can('platform.view'), asyncHandler(controller.incidents));
router.post('/platform/incidents', can('platform.manage'), validate(incidentSchema), asyncHandler(controller.saveIncident));
router.get('/platform/incidents/:id', numericParam('id'), can('platform.view'), asyncHandler(controller.incidentDetail));
router.post('/platform/incidents/:id/updates', numericParam('id'), can('platform.manage'), validate(incidentUpdateSchema), asyncHandler(controller.addIncidentUpdate));
router.delete('/platform/incidents/:id', numericParam('id'), can('platform.manage'), asyncHandler(controller.deleteIncident));

// Backups & storage
router.get('/platform/backups', can('platform.view'), asyncHandler(controller.backups));
router.post('/platform/backups', can('platform.manage'), validate(backupSchema), asyncHandler(controller.createBackup));
router.get('/platform/backups/:id/download', numericParam('id'), can('platform.manage'), asyncHandler(controller.downloadBackup));
router.post('/platform/backups/:id/verify', numericParam('id'), can('platform.manage'), asyncHandler(controller.verifyBackup));
router.delete('/platform/backups/:id', numericParam('id'), can('platform.manage'), asyncHandler(controller.deleteBackup));

module.exports = router;
