const express = require("express");
const router = express.Router();
const SubscriptionController = require("../controllers/subscription.controller");
const { authMiddleware, requireDriver } = require("../middleware/auth.middleware");

// Driver Subscriptions (0% Commission Passes)
router.get("/subscriptions/plans", authMiddleware, SubscriptionController.getPlans);
router.post("/subscriptions/purchase", authMiddleware, requireDriver, SubscriptionController.purchaseSubscription);
router.get("/subscriptions/active", authMiddleware, requireDriver, SubscriptionController.getActiveSubscription);
router.get("/subscriptions/history", authMiddleware, requireDriver, SubscriptionController.getHistory);

module.exports = router;
