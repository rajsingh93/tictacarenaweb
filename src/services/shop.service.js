'use strict';

const { admin, many, rpc, count } = require('../utils/db');
const { ApiError } = require('../utils/ApiError');
const { equippedItem, shopItem } = require('../utils/mappers');

let activeAvatarsCache = null;
let activeAvatarsExpiry = 0;
const SHOP_CACHE_TTL = 5 * 60 * 1000;

function invalidateCache() {
  activeAvatarsCache = null;
  activeAvatarsExpiry = 0;
}

async function getActiveAvatars() {
  const now = Date.now();
  if (activeAvatarsCache && now < activeAvatarsExpiry) {
    return activeAvatarsCache;
  }
  const rows = await many(
    admin
      .from('avatars')
      .select('id, name, type, price, image_url, emoji, rarity')
      .eq('is_active', true)
      .order('price', { ascending: false })
      .order('id', { ascending: true }),
    'Could not load shop items'
  );
  activeAvatarsCache = rows;
  activeAvatarsExpiry = now + SHOP_CACHE_TTL;
  return rows;
}

async function listItems(user, type) {
  const allActive = await getActiveAvatars();
  const filtered = type && type !== 'all' ? allActive.filter((i) => i.type === type) : allActive;

  if (user?.is_anonymous) {
    return {
      items: filtered.map((item) => shopItem(item, null))
    };
  }

  const ownedRows = await many(
    admin.from('purchased_avatars').select('avatar_id, equipped').eq('user_id', user.id),
    'Could not load your items'
  );

  const ownedMap = new Map(ownedRows.map((row) => [String(row.avatar_id), row]));
  return {
    items: filtered.map((item) => shopItem(item, ownedMap.get(String(item.id))))
  };
}

async function owned(user, { summary = false } = {}) {
  // Profile pages only show how many items the player owns; a count avoids
  // shipping the whole inventory for one number.
  if (summary) {
    const total = await count(
      admin
        .from('purchased_avatars')
        .select('avatar_id', { count: 'exact', head: true })
        .eq('user_id', user.id),
      'Could not count your vault items'
    );
    return { total };
  }
  const rows = await many(
    admin
      .from('purchased_avatars')
      .select('equipped, avatars(id, name, type, image_url, emoji, rarity)')
      .eq('user_id', user.id)
      .order('purchased_at', { ascending: false }),
    'Could not load your vault'
  );
  return { items: rows.map(equippedItem).filter((item) => item.id) };
}

/**
 * Counts the vault by item type without shipping the full inventory. The
 * dashboard only needs the totals, so this selects one joined column.
 */
async function vaultSummary(user) {
  const rows = await many(
    admin.from('purchased_avatars').select('avatars(type)').eq('user_id', user.id),
    'Could not load your vault'
  );
  let skins = 0;
  let frames = 0;
  for (const row of rows) {
    const type = row?.avatars?.type;
    if (type === 'skin') skins += 1;
    else if (type === 'frame') frames += 1;
  }
  return { skins, frames };
}

async function buy(user, itemId) {
  const id = Number(itemId);
  if (!Number.isInteger(id) || id <= 0) throw ApiError.badRequest('INVALID_ITEM', 'Invalid shop item');
  const result = await rpc('purchase_item', { p_user_id: user.id, p_avatar_id: id }, 'Could not buy that item');
  return {
    message: result?.message || 'Item purchased',
    coins: result?.coins,
    item: result?.item ? equippedItem({ avatars: result.item, equipped: true }) : null
  };
}

async function equip(user, itemId) {
  const id = Number(itemId);
  if (!Number.isInteger(id) || id <= 0) throw ApiError.badRequest('INVALID_ITEM', 'Invalid shop item');
  const result = await rpc('equip_item', { p_user_id: user.id, p_avatar_id: id }, 'Could not equip that item');
  return {
    message: result?.message || 'Item equipped',
    item: result?.item ? equippedItem({ avatars: result.item, equipped: true }) : null
  };
}

module.exports = { listItems, owned, vaultSummary, buy, equip, invalidateCache };
