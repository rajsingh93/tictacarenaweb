'use strict';

const platformOps = require('../services/platformOps.service');

async function summary(req, res) {
  res.json(await platformOps.summary(req.query));
}

async function runMonitor(req, res) {
  res.json(await platformOps.runMonitor(req.user, req));
}

/* Domains & TLS */

async function domains(req, res) {
  res.json(await platformOps.listDomains());
}

async function createDomain(req, res) {
  res.status(201).json(await platformOps.addDomain(req.user, req, req.body));
}

async function checkDomain(req, res) {
  res.json(await platformOps.checkDomain(req.user, req, req.params.id));
}

async function checkAllDomains(req, res) {
  res.json(await platformOps.checkAllDomains(req.user, req));
}

async function domainChecks(req, res) {
  res.json(await platformOps.domainChecks(req.params.id, req.query));
}

async function deleteDomain(req, res) {
  res.json(await platformOps.deleteDomain(req.user, req, req.params.id));
}

/* Integrations */

async function integrations(req, res) {
  res.json(await platformOps.listIntegrations());
}

async function checkIntegrations(req, res) {
  const results = await platformOps.runIntegrationChecks({ actor: req.user, req });
  res.json({ message: 'Integration checks finished', results });
}

/* Alerts */

async function alerts(req, res) {
  res.json(await platformOps.listAlerts(req.query));
}

async function saveAlertRule(req, res) {
  res.json(await platformOps.saveAlertRule(req.user, req, req.body));
}

async function deleteAlertRule(req, res) {
  res.json(await platformOps.deleteAlertRule(req.user, req, req.params.id));
}

async function updateAlertEvent(req, res) {
  res.json(await platformOps.updateAlertEvent(req.user, req, req.params.id, req.body));
}

async function evaluateAlerts(req, res) {
  res.json(await platformOps.evaluateAlerts({ actor: req.user, req }));
}

/* Incidents */

async function incidents(req, res) {
  res.json(await platformOps.listIncidents(req.query));
}

async function incidentDetail(req, res) {
  res.json(await platformOps.incidentDetail(req.params.id));
}

async function saveIncident(req, res) {
  res.json(await platformOps.saveIncident(req.user, req, req.body));
}

async function addIncidentUpdate(req, res) {
  res.json(await platformOps.addIncidentUpdate(req.user, req, req.params.id, req.body));
}

async function deleteIncident(req, res) {
  res.json(await platformOps.deleteIncident(req.user, req, req.params.id));
}

/* Backups */

async function backups(req, res) {
  res.json(await platformOps.listBackups(req.query));
}

async function createBackup(req, res) {
  res.status(201).json(await platformOps.createBackup(req.user, req, req.body));
}

async function downloadBackup(req, res) {
  const file = await platformOps.downloadBackup(req.user, req, req.params.id);
  res.setHeader('Content-Type', file.contentType);
  res.setHeader('Content-Disposition', `attachment; filename="${file.filename.replace(/[^a-zA-Z0-9._-]/g, '-')}"`);
  res.send(file.content);
}

async function verifyBackup(req, res) {
  res.json(await platformOps.verifyBackup(req.user, req, req.params.id));
}

async function deleteBackup(req, res) {
  res.json(await platformOps.deleteBackup(req.user, req, req.params.id));
}

module.exports = {
  summary,
  runMonitor,
  domains,
  createDomain,
  checkDomain,
  checkAllDomains,
  domainChecks,
  deleteDomain,
  integrations,
  checkIntegrations,
  alerts,
  saveAlertRule,
  deleteAlertRule,
  updateAlertEvent,
  evaluateAlerts,
  incidents,
  incidentDetail,
  saveIncident,
  addIncidentUpdate,
  deleteIncident,
  backups,
  createBackup,
  downloadBackup,
  verifyBackup,
  deleteBackup
};
