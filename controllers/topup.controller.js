'use strict';

const topupService = require('../services/topup.service');
const { invalidateUserCache } = require('../middleware/auth');

async function packages(req, res) {
  res.json(await topupService.packages());
}

async function createOrder(req, res) {
  const result = await topupService.createOrder(req.user, req.body);
  invalidateUserCache(req.user.id);
  res.status(201).json(result);
}

async function orders(req, res) {
  res.json(await topupService.orders(req.user, req.query.limit));
}

async function webhook(req, res) {
  res.json(await topupService.webhook(req.body, req.headers['x-topup-secret']));
}

module.exports = { packages, createOrder, orders, webhook };
