const express = require("express");
const router = express.Router();
const WalletController = require("../controllers/wallet.controller");
const PayoutController = require("../controllers/payout.controller");
const AdminPaymentController = require("../controllers/admin.controller");
const { adminAuthMiddleware } = require("../middleware/auth.middleware");

// Administrative Wallet Top-up & Overrides
router.post("/admin/wallets/manual-adjustment", adminAuthMiddleware, WalletController.adminManualAdjustment);
router.post("/admin/wallets/reconcile-thresholds", adminAuthMiddleware, AdminPaymentController.reconcileWalletThresholds);

// Payout Verification Queue
router.get("/admin/payout-requests", adminAuthMiddleware, PayoutController.adminListPayouts);
router.post("/admin/payout-requests/:id/status", adminAuthMiddleware, PayoutController.adminProcessPayout);

// Financial Settings & Taxation
router.get("/admin/settings/financial", adminAuthMiddleware, AdminPaymentController.getSettings);
router.put("/admin/settings/financial", adminAuthMiddleware, AdminPaymentController.updateSettings);

// Subscription Packages Configuration & Audit
router.post("/admin/subscriptions/plans", adminAuthMiddleware, AdminPaymentController.createPlan);
router.get("/admin/subscriptions/history", adminAuthMiddleware, AdminPaymentController.getAllSubscriptions);

module.exports = router;
