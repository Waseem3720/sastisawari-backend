const express = require("express");
const router = express.Router();
const ChatController = require("../controllers/chat.controller");
const { authMiddleware } = require("../middleware/auth.middleware");

// In-App Chat Rooms & Messages
router.get("/chat/rooms/:referenceId/messages", authMiddleware, ChatController.getMessages);
router.post("/chat/rooms/:referenceId/send", authMiddleware, ChatController.sendMessage);

module.exports = router;
