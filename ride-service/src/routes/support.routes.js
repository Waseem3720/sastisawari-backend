const express = require("express");
const router = express.Router();
const SupportController = require("../controllers/support.controller");
const { authMiddleware } = require("../middleware/auth.middleware");

// Customer & Driver Dispute Support Tickets
router.post("/support/tickets", authMiddleware, SupportController.createTicket);
router.get("/support/tickets", authMiddleware, SupportController.getMyTickets);
router.get("/support/tickets/:id/messages", authMiddleware, SupportController.getMessages);
router.post("/support/tickets/:id/messages", authMiddleware, SupportController.sendMessage);

module.exports = router;
