const express = require("express");
const router = express.Router();
const SOSController = require("../controllers/sos.controller");
const { authMiddleware, adminAuthMiddleware } = require("../middleware/auth.middleware");

// Passenger & Driver SOS Emergency
router.post("/safety/sos", authMiddleware, SOSController.triggerSOS);

// Admin Dashboard SOS Operations
router.get("/admin/sos/alerts", adminAuthMiddleware, SOSController.adminListAlerts);
router.put("/admin/sos/alerts/:id/status", adminAuthMiddleware, SOSController.adminUpdateAlertStatus);

module.exports = router;
