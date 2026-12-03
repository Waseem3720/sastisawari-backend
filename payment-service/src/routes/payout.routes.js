const express = require("express");
const router = express.Router();
const PayoutController = require("../controllers/payout.controller");
const { authMiddleware, requireDriver } = require("../middleware/auth.middleware");

// Driver Withdrawal Payouts & Provider Reconciliation Webhooks
router.post("/payouts/request", authMiddleware, requireDriver, PayoutController.requestPayout);
router.post("/payouts/callback/:provider", PayoutController.handlePayoutCallback);

module.exports = router;
