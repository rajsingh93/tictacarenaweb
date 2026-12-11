'use strict';

const shopService = require('../services/shop.service');
const { invalidateUserCache } = require('../middleware/auth');
const { invalidateEquippedCache } = require('../services/user.service');
const realtime = require('../socket/realtime');

async function items(req, res) {
  res.json(await shopService.listItems(req.user, req.query.type));
}

async function owned(req, res) {
  res.json(await shopService.owned(req.user, { summary: req.query.summary === '1' }));
}

async function buy(req, res) {
  const result = await shopService.buy(req.user, req.params.id);
  invalidateUserCache(req.user.id);
  invalidateEquippedCache(req.user.id);
  if (result?.coins !== undefined) realtime.toUser(req.user.id, 'economy:update', { coins: result.coins });
  res.json(result);
}

async function equip(req, res) {
  const result = await shopService.equip(req.user, req.params.id);
  invalidateUserCache(req.user.id);
  invalidateEquippedCache(req.user.id);
  res.json(result);
}

module.exports = { items, owned, buy, equip };
