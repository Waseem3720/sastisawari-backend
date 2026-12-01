const express = require("express");
const router = express.Router();
const SubscriptionController = require("../controllers/subscription.controller");
const { authMiddleware } = require("../middleware/auth.middleware");

// Driver Subscriptions (0% Commission Passes)
router.get("/subscriptions/plans", authMiddleware, SubscriptionController.getPlans);
router.post("/subscriptions/purchase", authMiddleware, SubscriptionController.purchaseSubscription);
router.get("/subscriptions/active", authMiddleware, SubscriptionController.getActiveSubscription);
router.get("/subscriptions/history", authMiddleware, SubscriptionController.getHistory);

module.exports = router;
