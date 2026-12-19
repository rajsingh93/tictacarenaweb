'use strict';

const traffic = require('../services/traffic.service');

async function visitors(req, res) {
  res.json(await traffic.visitorsReport(req.query));
}

async function live(req, res) {
  res.json(await traffic.trafficReport(req.query));
}

async function dashboard(req, res) {
  res.json(await traffic.dashboard(req.query));
}

module.exports = { visitors, live, dashboard };
