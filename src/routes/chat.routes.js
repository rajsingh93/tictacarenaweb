'use strict';

const express = require('express');
const asyncHandler = require('../utils/asyncHandler');
const chat = require('../controllers/chat.controller');
const { requireAuth, requireFullAccount } = require('../middleware/auth');
const { numericParam } = require('../middleware/validate');

const router = express.Router();
router.use(requireAuth);

// World chat is part of guest play. Private messages and inboxes are
// account-only, so a valid guest session cannot open them.
router.get('/world', asyncHandler(chat.worldHistory));
router.delete('/world/:id', numericParam('id'), asyncHandler(chat.deleteWorldMessage));

router.use(requireFullAccount);

router.get('/search/users', asyncHandler(chat.searchUsers));
router.get('/', asyncHandler(chat.list));
router.post('/delivered', asyncHandler(chat.delivered));

// Message-scoped actions come before the conversation id routes.
router.put('/messages/:id', numericParam('id'), asyncHandler(chat.editMessage));
router.delete('/messages/:id', numericParam('id'), asyncHandler(chat.deleteMessage));
router.post('/messages/:id/react', numericParam('id'), asyncHandler(chat.react));
router.delete('/messages/:id/react', numericParam('id'), asyncHandler(chat.unreact));
router.post('/messages/:id/forward', numericParam('id'), asyncHandler(chat.forwardMessage));

router.get('/:friendId/search', asyncHandler(chat.searchMessages));
router.put('/:friendId/read', asyncHandler(chat.markRead));
router.put('/:friendId/archive', asyncHandler(chat.archiveConversation));
router.put('/:friendId/pin', asyncHandler(chat.pinConversation));
router.put('/:friendId/mute', asyncHandler(chat.muteConversation));
router.post('/:friendId/clear', asyncHandler(chat.clearConversation));
router.delete('/:friendId', asyncHandler(chat.deleteConversation));
router.get('/:friendId', asyncHandler(chat.conversation));

module.exports = router;
