const express = require("express");
const router = express.Router();
const LoyaltyController = require("../controllers/loyalty.controller");
const { authMiddleware, requirePassenger } = require("../middleware/auth.middleware");

// Customer Loyalty Points
router.get("/loyalty/summary", authMiddleware, requirePassenger, LoyaltyController.getSummary);
router.post("/loyalty/convert", authMiddleware, requirePassenger, LoyaltyController.convertPoints);

module.exports = router;
