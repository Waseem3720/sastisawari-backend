const express = require("express");
const router = express.Router();
const TelephonyController = require("../controllers/telephony.controller");
const { authMiddleware } = require("../middleware/auth.middleware");

// Privacy Masked Phone Proxy Number & Carrier Voice Bridge Webhook
router.get("/telephony/masked-session/:rideId", authMiddleware, TelephonyController.getMaskedCallSession);
router.post("/telephony/voice-webhook", TelephonyController.handleVoiceWebhook);

module.exports = router;
