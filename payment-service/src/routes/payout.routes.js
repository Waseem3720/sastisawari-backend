const express = require("express");
const router = express.Router();
const PayoutController = require("../controllers/payout.controller");
const { authMiddleware } = require("../middleware/auth.middleware");

// Driver Withdrawal Payouts
router.post("/payouts/request", authMiddleware, PayoutController.requestPayout);

module.exports = router;
