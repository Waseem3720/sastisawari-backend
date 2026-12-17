const express = require("express");
const router = express.Router();
const PayoutController = require("../controllers/payout.controller");
const { authMiddleware, requireDriver } = require("../middleware/auth.middleware");

// Driver Bank Account & Withdrawal Payouts & Provider Reconciliation Webhooks
router.get("/payouts/bank-account", authMiddleware, requireDriver, PayoutController.getBankAccount);
router.put("/payouts/bank-account", authMiddleware, requireDriver, PayoutController.upsertBankAccount);
router.post("/payouts/request", authMiddleware, requireDriver, PayoutController.requestPayout);
router.post("/payouts/callback/:provider", PayoutController.handlePayoutCallback);

module.exports = router;
