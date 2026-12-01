const express = require("express");
const router = express.Router();
const LoyaltyController = require("../controllers/loyalty.controller");
const { authMiddleware } = require("../middleware/auth.middleware");

// Customer Loyalty Points
router.get("/loyalty/summary", authMiddleware, LoyaltyController.getSummary);
router.post("/loyalty/convert", authMiddleware, LoyaltyController.convertPoints);

module.exports = router;
